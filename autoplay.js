// ============================================================
// DekantPM Comparison — Autoplay
// Self-driving population that hands-free exercises the current market.
// Loaded LAST; only reads/writes globals that already exist elsewhere
// (dualMarket, traderRegistry, showToast, switchMainTab, refreshDistCharts, ...).
// All behaviour is opt-in via the setup-tab Autoplay card. When idle it costs
// nothing; when running it locks the page and drives the market on a timer.
// ============================================================
'use strict';

// --- module-scoped state ---
var autoplayState = {
  running: false,
  cfg: null,           // frozen snapshot of the setup form when Start was pressed
  timer: null,         // setTimeout handle for the next tick
  durationTimer: null, // setTimeout handle for the duration cap
  elapsedTimer: null,  // setInterval handle for the floating-bar clock
  startedAt: 0,
  actionsCount: 0,
  byType: { buy: 0, sell: 0, addLp: 0, removeLp: 0, topUp: 0, resolve: 0, skip: 0 },
  errors: [],          // [{ t: msSinceStart, action, message }]
  stickyTrader: null,  // name — occasionally reused for consecutive actions
  stickyLeft: 0,       // how many more actions to force the sticky trader for
  finishedByResolve: false,
  durationExpired: false,
};

// Traders auto-defined by the "define" mode; tracked so we can offer to prune
// them from the persistent registry at the end.
var autoplayDefinedTraders = [];

// ============================================================
// SETUP — form wiring
// ============================================================
document.addEventListener('DOMContentLoaded', function () {
  var modeSel = document.getElementById('autoplayTradersMode');
  if (modeSel) modeSel.addEventListener('change', _autoplaySyncTraderModeUi);
  _autoplaySyncTraderModeUi();
});

function _autoplaySyncTraderModeUi() {
  var mode = _autoplayField('autoplayTradersMode', 'existing');
  var show = mode === 'define';
  var cg = document.getElementById('autoplayTraderCountGroup');
  var sg = document.getElementById('autoplayTraderSeedGroup');
  if (cg) cg.style.display = show ? '' : 'none';
  if (sg) sg.style.display = show ? '' : 'none';
}

// ============================================================
// LIFECYCLE — start / stop
// ============================================================
function startAutoplay() {
  if (autoplayState.running) return; // guard against double-clicks
  var cfg = _autoplayReadConfig();
  if (cfg.error) return showToast(cfg.error, 'error');

  // Handle market state:
  //   (a) no market   → create a random one (needs a variant + BMM defaults from the form)
  //   (b) resolved    → confirm before wiping + auto-creating a fresh one
  //   (c) active      → just continue from here
  var hasMarket = !!(dualMarket && dualMarket.initialized);
  var isResolved = hasMarket && dualMarket.smk && dualMarket.smk.resolved;

  if (isResolved) {
    // Confirm before wiping the resolved market so the user doesn't lose the payout view.
    var _startReplace = function () {
      _autoplayEnsureMarket(cfg);
      if (!dualMarket || !dualMarket.initialized || dualMarket.smk.resolved) {
        return showToast('Autoplay: failed to replace resolved market.', 'error');
      }
      _autoplayBegin(cfg);
    };
    if (typeof showConfirmModal === 'function') {
      showConfirmModal(
        'Replace resolved market?',
        'The current market is already resolved. Autoplay will discard it and create a fresh random market to run on. Continue?',
        _startReplace
      );
    } else if (window.confirm('Current market is resolved. Replace with a fresh random market and start autoplay?')) {
      _startReplace();
    }
    return;
  }

  if (!hasMarket) {
    // Random market seeded from the form's current values, then we take over.
    _autoplayEnsureMarket(cfg);
    // If market creation failed (e.g. invalid setup values) bail out cleanly
    // instead of starting a loop that has no market to act on.
    if (!dualMarket || !dualMarket.initialized) {
      return showToast('Autoplay: failed to create initial market — check setup values.', 'error');
    }
  }

  _autoplayBegin(cfg);
}

function _autoplayBegin(cfg) {
  // Optionally seed a fresh trader population.
  autoplayDefinedTraders = [];
  if (cfg.tradersMode === 'define') _autoplayDefineTraders(cfg);

  // Sanity check: after all of the above we must have at least one trader.
  var live = _autoplayLiveTraders();
  if (!live.length) {
    // Fallback: mint a single seeded trader so the loop has someone to act as.
    var seedName = 'AutoTrader-1';
    var seed = cfg.traderSeed || 50000;
    traderRegistry.push({ name: seedName, balance: seed });
    if (typeof saveTraderRegistry === 'function') saveTraderRegistry();
    if (dualMarket && dualMarket.initialized) dualMarket.addTrader(seedName, seed);
    autoplayDefinedTraders.push(seedName);
    if (typeof renderTraderList === 'function') renderTraderList();
    if (typeof updateTraderSelectors === 'function') updateTraderSelectors();
  }

  autoplayState.running = true;
  autoplayState.cfg = cfg;
  autoplayState.startedAt = Date.now();
  autoplayState.actionsCount = 0;
  autoplayState.byType = { buy: 0, sell: 0, addLp: 0, removeLp: 0, topUp: 0, resolve: 0, skip: 0 };
  autoplayState.errors = [];
  autoplayState.stickyTrader = null;
  autoplayState.stickyLeft = 0;
  autoplayState.finishedByResolve = false;
  autoplayState.durationExpired = false;

  _autoplayOpenBar();
  _autoplayLockUi(true);
  _autoplaySetStatus('Warming up…');

  if (cfg.durationSec && cfg.durationSec > 0) {
    autoplayState.durationTimer = setTimeout(function () {
      autoplayState.durationExpired = true;
      _autoplaySetStatus('Duration reached — winding down.');
    }, cfg.durationSec * 1000);
  }

  autoplayState.elapsedTimer = setInterval(_autoplayTickElapsed, 500);
  _autoplayTickElapsed();
  _autoplayRefreshChips();
  _autoplaySetBarTone('idle');
  _autoplayShowProgress(!!cfg.durationSec);

  // Kick off the loop.
  autoplayState.timer = setTimeout(_autoplayLoopTick, Math.max(120, cfg.interval - 300));
}

function stopAutoplay(reason) {
  if (!autoplayState.running) {
    // Even if not running, close the summary if it's the second stop click.
    return;
  }
  autoplayState.running = false;
  if (autoplayState.timer)         { clearTimeout(autoplayState.timer);         autoplayState.timer = null; }
  if (autoplayState.durationTimer) { clearTimeout(autoplayState.durationTimer); autoplayState.durationTimer = null; }
  if (autoplayState.elapsedTimer)  { clearInterval(autoplayState.elapsedTimer); autoplayState.elapsedTimer = null; }
  _autoplayCloseBar();
  _autoplayLockUi(false);
  _autoplayShowSummary(reason || 'stop');
}

// Resolve now: user-triggered resolve mid-run (independent of duration).
// Uses whatever resolve mode was chosen in setup.
function autoplayResolveNow() {
  if (!autoplayState.running) return;
  _autoplaySetStatus('Resolving now…');
  var ok = _autoplayDoResolve(autoplayState.cfg.resolveMode);
  if (ok) {
    autoplayState.finishedByResolve = true;
    stopAutoplay('resolve');
  } else {
    // If resolve failed for some reason (already resolved, no market), still stop.
    stopAutoplay('resolve-error');
  }
}

// ============================================================
// MAIN LOOP
// ============================================================
function _autoplayLoopTick() {
  if (!autoplayState.running) return;

  // Market might have been resolved by us on a previous tick — end cleanly.
  if (dualMarket && dualMarket.smk && dualMarket.smk.resolved) {
    autoplayState.finishedByResolve = true;
    stopAutoplay('resolve');
    return;
  }

  // Duration expired: if Resolve is allowed, do it once and end; otherwise stop.
  if (autoplayState.durationExpired) {
    if (autoplayState.cfg.allow.resolve) {
      var ok = _autoplayDoResolve(autoplayState.cfg.resolveMode);
      if (ok) autoplayState.finishedByResolve = true;
      stopAutoplay(ok ? 'duration-resolve' : 'duration-noop');
    } else {
      stopAutoplay('duration');
    }
    return;
  }

  try {
    _autoplayDoOneAction();
  } catch (e) {
    _autoplayRecordError('runtime', e && e.message ? e.message : String(e));
  }

  // Schedule the next tick with a bit of jitter so it feels less mechanical.
  var base = autoplayState.cfg.interval;
  var jitter = base * (0.85 + Math.random() * 0.3); // ±15%
  autoplayState.timer = setTimeout(_autoplayLoopTick, Math.max(120, Math.round(jitter)));
}

function _autoplayDoOneAction() {
  // Roll a set of *allowed and currently-feasible* actions with weights, pick one.
  var choices = _autoplayFeasibleActions();
  if (!choices.length) {
    // Nothing is currently feasible (e.g. no traders can buy AND nobody has
    // positions to sell). Fall through as a skipped tick so we don't crash;
    // usually the next tick will find something (a top-up, etc.).
    autoplayState.byType.skip++;
    _autoplaySetStatus('Nothing feasible right now — waiting.');
    return;
  }
  var pick = _autoplayWeightedPick(choices);
  var trader = _autoplayPickTrader(pick.action);

  // Some actions target LPs, some target traders. resolve doesn't need a trader.
  if (!trader && pick.action !== 'resolve') {
    autoplayState.byType.skip++;
    _autoplaySetStatus('No suitable trader for ' + pick.action + ' — skipping.');
    return;
  }

  switch (pick.action) {
    case 'buy':      _autoplaySetBarTone('buy');     _autoplayGoto('distribution'); _autoplayDoBuy(trader);      break;
    case 'sell':     _autoplaySetBarTone('sell');    _autoplayGoto('selling');      _autoplayDoSell(trader);     break;
    case 'addLp':    _autoplaySetBarTone('lp');      _autoplayGoto('lp');           _autoplayDoAddLp(trader);    break;
    case 'removeLp': _autoplaySetBarTone('lp');      _autoplayGoto('lp');           _autoplayDoRemoveLp(trader); break;
    case 'topUp':    _autoplaySetBarTone('topup');                                  _autoplayDoTopUp(trader);    break;
    case 'resolve':  _autoplaySetBarTone('resolve'); _autoplayGoto('resolve');      _autoplayDoResolveEndsRun(); break;
  }
}

// ============================================================
// ACTION FEASIBILITY & PICKING
// ============================================================
function _autoplayFeasibleActions() {
  var allow = autoplayState.cfg.allow;
  var out = [];

  var buyersExist  = _autoplayAnyTraderHasCash(500);       // ≥ $500 to buy
  var sellersExist = _autoplayAnyTraderHasLots();
  var lpAddExist   = _autoplayAnyTraderHasCash(1000);
  var lpRemoveExist = _autoplayAnyTraderHasLpShares();
  var topUpExist   = _autoplayAnyTraderLowOnCash();

  if (allow.buy      && buyersExist)   out.push({ action: 'buy',      weight: 40 });
  if (allow.sell     && sellersExist)  out.push({ action: 'sell',     weight: 30 });
  if (allow.addLp    && lpAddExist)    out.push({ action: 'addLp',    weight: 8 });
  if (allow.removeLp && lpRemoveExist) out.push({ action: 'removeLp', weight: 6 });
  if (allow.topUp    && topUpExist)    out.push({ action: 'topUp',    weight: 12 });
  // Resolve is only picked as a random action LATE in the run (last 10% of duration),
  // and even then, only rarely. It normally fires via duration-expiry or the Resolve-now
  // button. Without this, a fresh market would risk resolving on the first tick.
  var late = _autoplayIsLateInRun();
  if (allow.resolve && late) out.push({ action: 'resolve', weight: 4 });

  return out;
}

function _autoplayIsLateInRun() {
  if (!autoplayState.cfg.durationSec) return false;
  var elapsed = (Date.now() - autoplayState.startedAt) / 1000;
  return elapsed > 0.9 * autoplayState.cfg.durationSec;
}

function _autoplayWeightedPick(choices) {
  var total = 0;
  for (var i = 0; i < choices.length; i++) total += choices[i].weight;
  var r = Math.random() * total;
  for (var j = 0; j < choices.length; j++) {
    r -= choices[j].weight;
    if (r <= 0) return choices[j];
  }
  return choices[choices.length - 1];
}

function _autoplayPickTrader(action) {
  // Sticky-trader bias: with some probability, reuse the same trader for a
  // small burst of actions. Feels more like a real user than uniformly random.
  if (autoplayState.stickyLeft > 0 && autoplayState.stickyTrader &&
      _autoplayTraderCanDo(autoplayState.stickyTrader, action)) {
    autoplayState.stickyLeft--;
    return autoplayState.stickyTrader;
  }

  var candidates = _autoplayLiveTraders().filter(function (n) {
    return _autoplayTraderCanDo(n, action);
  });
  if (!candidates.length) return null;

  var pick = candidates[Math.floor(Math.random() * candidates.length)];

  // With p=0.35, become sticky on this trader for the next 1–3 actions.
  if (Math.random() < 0.35) {
    autoplayState.stickyTrader = pick;
    autoplayState.stickyLeft = 1 + Math.floor(Math.random() * 3);
  } else {
    autoplayState.stickyTrader = null;
    autoplayState.stickyLeft = 0;
  }
  return pick;
}

function _autoplayTraderCanDo(name, action) {
  var t = dualMarket.traders[name];
  if (!t) return false;
  var minCash = Math.min(t.smkWallet, t.bmmWallet);
  switch (action) {
    case 'buy':      return minCash >= 500;
    case 'sell':    return _autoplayTraderHasLots(name);
    case 'addLp':    return minCash >= 1000;
    case 'removeLp': return _autoplayTraderHasLpShares(name);
    case 'topUp':    return minCash < 5000; // top up the low-cash traders
    case 'resolve':  return true;
    default:         return false;
  }
}

// ============================================================
// ACTIONS
// ============================================================
function _autoplayDoBuy(name) {
  var t = dualMarket.traders[name];
  var minCash = Math.min(t.smkWallet, t.bmmWallet);
  var range = _autoplayMarketRange();

  // Sensible μ around the midpoint but drifting; σ ~ 15–35% of range width.
  var mid = (range.min + range.max) / 2;
  var span = range.max - range.min;
  var mu = mid + (Math.random() - 0.5) * span * 0.6;
  mu = Math.max(range.min, Math.min(range.max, mu));
  var sigma = span * (0.12 + Math.random() * 0.25);

  // Amount: 3–12% of the trader's smaller wallet, capped at $20k, floor $500.
  var frac = 0.03 + Math.random() * 0.09;
  var amount = Math.round(Math.max(500, Math.min(20000, minCash * frac)));
  if (amount > minCash) amount = Math.floor(minCash * 0.8);
  if (amount < 200) return; // too poor — skip

  _autoplaySetStatus(name + ' buying ' + _autoplayFmt(amount) + ' around ' + mu.toFixed(1));
  var r = dualMarket.distributionBuy(name, mu, sigma, amount);
  autoplayState.byType.buy++;
  autoplayState.actionsCount++;
  _autoplayHandleResult('buy', name, r);
  _autoplayBumpChip('buy');
  if (typeof refreshDistCharts === 'function') refreshDistCharts();
  if (typeof renderTraderList === 'function') renderTraderList();
}

function _autoplayDoSell(name) {
  var lots = dualMarket.getTraderLots(name);
  if (!lots.length) return;
  // Prefer the largest lot most of the time, but sometimes pick a random one.
  var lot = Math.random() < 0.7 ? lots[0] : lots[Math.floor(Math.random() * lots.length)];
  // Unwind between 30% and 100% of the lot.
  var frac = 0.3 + Math.random() * 0.7;
  var amount = Math.max(1, Math.round(lot.q * frac));
  if (amount > lot.q) amount = lot.q;

  _autoplaySetStatus(name + ' selling ' + _autoplayFmt(amount) + ' tokens (μ=' + lot.mu.toFixed(1) + ')');
  var r = dualMarket.distributionSell(name, lot.mu, lot.sigma, amount);
  autoplayState.byType.sell++;
  autoplayState.actionsCount++;
  _autoplayHandleResult('sell', name, r);
  _autoplayBumpChip('sell');
  if (typeof refreshSellCharts === 'function') refreshSellCharts();
  if (typeof syncSelectedPositionWithRegistry === 'function') syncSelectedPositionWithRegistry();
  if (typeof renderTraderList === 'function') renderTraderList();
}

function _autoplayDoAddLp(name) {
  var t = dualMarket.traders[name];
  var minCash = Math.min(t.smkWallet, t.bmmWallet);
  var frac = 0.05 + Math.random() * 0.15;
  var amount = Math.round(Math.max(1000, Math.min(30000, minCash * frac)));
  if (amount > minCash) amount = Math.floor(minCash * 0.6);
  if (amount < 500) return;

  _autoplaySetStatus(name + ' adding LP: ' + _autoplayFmt(amount));
  var r = dualMarket.addLiquidity(name, amount);
  autoplayState.byType.addLp++;
  autoplayState.actionsCount++;
  _autoplayHandleResult('addLp', name, r);
  _autoplayBumpChip('addLp');
  if (typeof refreshLpTab === 'function') refreshLpTab();
  if (typeof renderTraderList === 'function') renderTraderList();
}

function _autoplayDoRemoveLp(name) {
  var lp = dualMarket.smk.lpProviders[name];
  if (!lp || lp.shares <= 0) return;
  var pool = dualMarket.smk.getPool();
  var maxNotional = pool * lp.shares / dualMarket.smk.totalLpShares;
  var frac = 0.2 + Math.random() * 0.7;
  var amount = Math.round(Math.max(100, maxNotional * frac));
  if (amount > maxNotional) amount = Math.floor(maxNotional * 0.95);

  _autoplaySetStatus(name + ' removing LP: ' + _autoplayFmt(amount));
  var r = dualMarket.removeLiquidity(name, amount);
  autoplayState.byType.removeLp++;
  autoplayState.actionsCount++;
  _autoplayHandleResult('removeLp', name, r);
  _autoplayBumpChip('removeLp');
  if (typeof refreshLpTab === 'function') refreshLpTab();
  if (typeof renderTraderList === 'function') renderTraderList();
}

function _autoplayDoTopUp(name) {
  var amount = 5000 + Math.floor(Math.random() * 20000);
  var t = dualMarket.traders[name];
  if (!t) return;
  t.smkWallet += amount;
  t.bmmWallet += amount;
  for (var i = 0; i < traderRegistry.length; i++) {
    if (traderRegistry[i].name === name) {
      traderRegistry[i].balance += amount;
      break;
    }
  }
  if (typeof saveTraderRegistry === 'function') saveTraderRegistry();
  autoplayState.byType.topUp++;
  autoplayState.actionsCount++;
  _autoplayBumpChip('topUp');
  _autoplaySetStatus('Top up ' + name + ': +' + _autoplayFmt(amount));
  if (typeof renderTraderList === 'function') renderTraderList();
}

function _autoplayDoResolveEndsRun() {
  var ok = _autoplayDoResolve(autoplayState.cfg.resolveMode);
  if (ok) {
    autoplayState.finishedByResolve = true;
    // The next loop tick will notice smk.resolved and end the run cleanly.
  }
}

function _autoplayDoResolve(mode) {
  if (!dualMarket || !dualMarket.initialized) return false;
  if (dualMarket.smk.resolved) return false;

  var value;
  if (mode === 'random') {
    value = _autoplayRandomResolveValue();
  } else {
    value = _autoplayConcentratedResolveValue();
  }
  autoplayState.byType.resolve++;
  autoplayState.actionsCount++;

  var r = dualMarket.resolve(value);
  if (r && r.error) {
    _autoplayRecordError('resolve', r.error);
    return false;
  }
  if (r && r.smk && r.smk.error) {
    _autoplayRecordError('resolve', 'SMK: ' + r.smk.error);
    return false;
  }
  if (r && r.bmm && r.bmm.error) {
    _autoplayRecordError('resolve', 'BMM: ' + r.bmm.error);
    return false;
  }

  // Mirror the module-scoped state that resolve.js uses so any future
  // re-render (tab switch, stats mode toggle) picks up this resolution
  // without a NullReference. resolve.js declares them as `var` at top
  // level so they exist as globals on `window`; assigning through
  // `window.` avoids strict-mode ReferenceError if that script ever
  // failed to load.
  try { window.lastResolveValue  = value; } catch (_e) {}
  try { window.lastResolveResult = r;     } catch (_e) {}

  // Reuse the existing render path so the resolve tab is fully populated
  // (payout tables, kernel viz, story button) without duplicating logic.
  try {
    if (typeof renderResolveSummary === 'function' && r && r.smk) {
      renderResolveSummary(r, value);
      if (typeof renderPayoutTable === 'function') renderPayoutTable(r);
      if (typeof renderKernelChart === 'function' && r.bmm) renderKernelChart(r.bmm.winningBin);
      var cards = ['resolveSummaryCard', 'payoutTableWrapper', 'kernelVizCard'];
      for (var ci = 0; ci < cards.length; ci++) {
        var el = document.getElementById(cards[ci]);
        if (el) el.style.display = '';
      }
      var btn = document.getElementById('resolveBtn');
      if (btn) btn.textContent = 'Re-resolve';
      if (typeof applyResolutionMarkers === 'function') applyResolutionMarkers();
      if (typeof renderPayoutAnalysisChart === 'function') {
        renderPayoutAnalysisChart();
        var paCard = document.getElementById('payoutAnalysisCard');
        if (paCard) paCard.style.display = '';
      }
      if (typeof applyStatsMode === 'function') applyStatsMode();
      if (typeof showStoryButton === 'function') showStoryButton();
      if (typeof refreshStoryOutdated === 'function') refreshStoryOutdated();
    }
  } catch (e) {
    _autoplayRecordError('resolve-render', e && e.message ? e.message : String(e));
  }

  _autoplaySetStatus('Resolved at ' + value.toFixed(1));
  return true;
}

// ============================================================
// RESOLVE VALUE PICKERS
// ============================================================
function _autoplayRandomResolveValue() {
  var r = _autoplayMarketRange();
  return r.min + Math.random() * (r.max - r.min);
}

// Concentrated: sum per-bin token holdings across all traders and pick a
// random value inside the densest bin. This is meaningful even for BMM lots
// because getTraderHoldingsOnGrid projects Gaussian contracts back onto the
// bin grid.
function _autoplayConcentratedResolveValue() {
  var range = _autoplayMarketRange();
  var span = range.max - range.min;
  if (!dualMarket || !dualMarket.smk) return range.min + Math.random() * span;

  var N = dualMarket.smk.N;
  var centers = dualMarket.smk.centers;
  var totals = new Array(N).fill(0);
  var traderNames = Object.keys(dualMarket.traders || {});
  for (var i = 0; i < traderNames.length; i++) {
    var name = traderNames[i];
    try {
      var smkH = dualMarket.smk.getTraderHoldingsOnGrid ? dualMarket.smk.getTraderHoldingsOnGrid(name) : null;
      var bmmH = dualMarket.bmm.getTraderHoldingsOnGrid ? dualMarket.bmm.getTraderHoldingsOnGrid(name) : null;
      for (var b = 0; b < N; b++) {
        if (smkH && typeof smkH[b] === 'number') totals[b] += smkH[b];
        if (bmmH && typeof bmmH[b] === 'number') totals[b] += bmmH[b];
      }
    } catch (e) { /* silently skip a broken trader */ }
  }

  // If nobody has positions, fall back to random.
  var maxVal = 0, maxIdx = -1;
  for (var b2 = 0; b2 < N; b2++) if (totals[b2] > maxVal) { maxVal = totals[b2]; maxIdx = b2; }
  if (maxIdx < 0 || maxVal <= 0) return range.min + Math.random() * span;

  // Pick a value inside the winning bin's neighborhood. Add a tiny jitter so
  // we don't always land on the exact center.
  var binWidth = span / N;
  var center = centers[maxIdx];
  return Math.max(range.min, Math.min(range.max, center + (Math.random() - 0.5) * binWidth * 0.9));
}

// ============================================================
// RESULT HANDLING & ERRORS
// ============================================================
// Distinguish "expected refusals" (insufficient balance, no lot, etc.) from
// unexpected errors (engine bug, sync divergence). Only unexpected ones get
// surfaced in the summary; the rest are normal outcomes of a random pick.
var _AUTOPLAY_EXPECTED_ERROR_PATTERNS = [
  /insufficient/i,
  /invalid amount/i,
  /no.*positions?/i,
  /no.*lots?/i,
  /already exist/i,
  /Unknown trader/i,
  /Unknown user/i,
  /Market not initialized/i,
  /wallet/i,
  /balance/i,
  /No tokens to sell/i,
];

function _autoplayIsExpectedError(msg) {
  if (!msg) return true;
  for (var i = 0; i < _AUTOPLAY_EXPECTED_ERROR_PATTERNS.length; i++) {
    if (_AUTOPLAY_EXPECTED_ERROR_PATTERNS[i].test(msg)) return true;
  }
  return false;
}

function _autoplayHandleResult(action, trader, r) {
  if (!r) return;
  var msg = null;
  if (r.error) msg = r.error;
  else if (r.smk && r.smk.error) msg = 'SMK: ' + r.smk.error;
  else if (r.bmm && r.bmm.error) msg = 'BMM: ' + r.bmm.error;
  if (!msg) return;
  if (_autoplayIsExpectedError(msg)) return; // benign — log-and-move-on
  _autoplayRecordError(action, msg + ' (trader: ' + trader + ')');
}

function _autoplayRecordError(action, message) {
  autoplayState.errors.push({
    t: Date.now() - autoplayState.startedAt,
    action: action,
    message: message,
  });
  _autoplayBumpChip('err');
}

// ============================================================
// UI PLUMBING — bar, lock, tab switching, summary
// ============================================================
function _autoplayOpenBar() {
  var bar = document.getElementById('autoplayBar');
  if (bar) { bar.classList.add('is-open'); bar.setAttribute('data-tone', 'idle'); }
  var startBtn = document.getElementById('autoplayStartBtn');
  if (startBtn) startBtn.disabled = true;
  var hint = document.getElementById('autoplayStateHint');
  if (hint) hint.textContent = 'Running…';
}

function _autoplayCloseBar() {
  var bar = document.getElementById('autoplayBar');
  if (bar) { bar.classList.remove('is-open'); bar.setAttribute('data-tone', 'idle'); }
  var startBtn = document.getElementById('autoplayStartBtn');
  if (startBtn) startBtn.disabled = false;
  var hint = document.getElementById('autoplayStateHint');
  if (hint) hint.textContent = 'Idle';
}

// Colour the bar (dot, border, glow, elapsed chip) by the action currently
// in flight. Purely cosmetic — a quick visual cue for what the AI is doing.
function _autoplaySetBarTone(tone) {
  var bar = document.getElementById('autoplayBar');
  if (bar) bar.setAttribute('data-tone', tone || 'idle');
}

// Update chip counter values + trigger a small bump animation on the one
// that just incremented. Called after every action.
function _autoplayBumpChip(kind) {
  _autoplayRefreshChips();
  var idMap = {
    buy:      'autoplayChipBuy',
    sell:     'autoplayChipSell',
    addLp:    'autoplayChipAddLp',
    removeLp: 'autoplayChipRemoveLp',
    topUp:    'autoplayChipTopUp',
    err:      'autoplayChipErr',
  };
  var id = idMap[kind];
  if (!id) return;
  var el = document.getElementById(id);
  if (!el) return;
  var chip = el.closest ? el.closest('.autoplay-chip') : null;
  if (!chip) return;
  chip.classList.remove('is-bump');
  // Force reflow so the animation restarts if it's already playing.
  void chip.offsetWidth;
  chip.classList.add('is-bump');
}
function _autoplayRefreshChips() {
  var by = autoplayState.byType;
  var mapping = [
    ['autoplayChipBuy',      by.buy || 0],
    ['autoplayChipSell',     by.sell || 0],
    ['autoplayChipAddLp',    by.addLp || 0],
    ['autoplayChipRemoveLp', by.removeLp || 0],
    ['autoplayChipTopUp',    by.topUp || 0],
    ['autoplayChipErr',      autoplayState.errors.length || 0],
  ];
  for (var i = 0; i < mapping.length; i++) {
    var el = document.getElementById(mapping[i][0]);
    if (el) el.textContent = String(mapping[i][1]);
  }
}
function _autoplayShowProgress(on) {
  var wrap = document.getElementById('autoplayBarProgressWrap');
  if (wrap) wrap.style.display = on ? '' : 'none';
  var fill = document.getElementById('autoplayBarProgressFill');
  if (fill) fill.style.width = '0%';
}
function _autoplayTickProgress() {
  if (!autoplayState.cfg || !autoplayState.cfg.durationSec) return;
  var pct = Math.min(100, Math.max(0,
    100 * (Date.now() - autoplayState.startedAt) / (autoplayState.cfg.durationSec * 1000)));
  var fill = document.getElementById('autoplayBarProgressFill');
  if (fill) fill.style.width = pct.toFixed(1) + '%';
}

function _autoplayLockUi(lock) {
  var el = document.getElementById('autoplayLock');
  if (!el) return;
  el.classList.toggle('is-open', !!lock);
  el.setAttribute('aria-hidden', lock ? 'false' : 'true');
}

function _autoplaySetStatus(text) {
  var el = document.getElementById('autoplayBarStatus');
  if (el) el.textContent = text;
}

function _autoplayTickElapsed() {
  var el = document.getElementById('autoplayBarElapsed');
  if (el) {
    var s = Math.floor((Date.now() - autoplayState.startedAt) / 1000);
    var mm = Math.floor(s / 60);
    var ss = s % 60;
    el.textContent = mm > 0 ? (mm + 'm' + (ss < 10 ? '0' : '') + ss + 's') : (s + 's');
  }
  _autoplayTickProgress();
}

// Switch tabs by *finding* the tab button in the tab bar (switchMainTab needs
// a real Element for its .active toggle; passing null crashes).
function _autoplayGoto(tabId) {
  var tabs = document.querySelectorAll('#mainTabs .tab');
  var mapById = {
    setup: 0, distribution: 1, selling: 2, lp: 3, resolve: 4,
  };
  var idx = mapById[tabId];
  var btn = tabs[idx];
  // Setup tab stays disabled-friendly; other tabs may still be disabled if
  // the market wasn't created via the normal flow. Force-enable so autoplay
  // can visit them.
  var byId = ['tabDistribution', 'tabSelling', 'tabLp', 'tabResolve'];
  for (var i = 0; i < byId.length; i++) {
    var b = document.getElementById(byId[i]);
    if (b && b.disabled) b.disabled = false;
  }
  if (!btn) return;
  if (typeof switchMainTab === 'function') switchMainTab(tabId, btn);
}

// ============================================================
// MARKET & TRADERS — helpers
// ============================================================
function _autoplayLiveTraders() {
  if (!dualMarket || !dualMarket.traders) return [];
  var out = [];
  for (var name in dualMarket.traders) {
    if (name === 'Creator') continue;
    out.push(name);
  }
  return out;
}

function _autoplayAnyTraderHasCash(min) {
  var live = _autoplayLiveTraders();
  for (var i = 0; i < live.length; i++) {
    var t = dualMarket.traders[live[i]];
    if (Math.min(t.smkWallet, t.bmmWallet) >= min) return true;
  }
  return false;
}
function _autoplayAnyTraderLowOnCash() {
  var live = _autoplayLiveTraders();
  for (var i = 0; i < live.length; i++) {
    var t = dualMarket.traders[live[i]];
    if (Math.min(t.smkWallet, t.bmmWallet) < 5000) return true;
  }
  return false;
}
function _autoplayTraderHasLots(name) {
  try {
    var lots = dualMarket.getTraderLots(name);
    return lots && lots.length > 0;
  } catch (e) { return false; }
}
function _autoplayAnyTraderHasLots() {
  var live = _autoplayLiveTraders();
  for (var i = 0; i < live.length; i++) if (_autoplayTraderHasLots(live[i])) return true;
  return false;
}
function _autoplayTraderHasLpShares(name) {
  var lp = dualMarket.smk.lpProviders[name];
  return !!(lp && lp.shares > 0);
}
function _autoplayAnyTraderHasLpShares() {
  var live = _autoplayLiveTraders();
  for (var i = 0; i < live.length; i++) if (_autoplayTraderHasLpShares(live[i])) return true;
  return false;
}
function _autoplayMarketRange() {
  return { min: dualMarket.smk.rangeMin, max: dualMarket.smk.rangeMax };
}

// ============================================================
// MARKET CREATION — for the "no market yet" path
// ============================================================
function _autoplayEnsureMarket(cfg) {
  // Create a random market by nudging the form values, then reusing the
  // existing createMarket() so we don't reimplement its validation and
  // side effects. All setup-tab controls still exist while the tab is off
  // screen, so this is safe.
  var setEl = function (id, val) {
    var el = document.getElementById(id); if (el) el.value = val;
  };
  var randInt = function (lo, hi) { return lo + Math.floor(Math.random() * (hi - lo + 1)); };
  var randPick = function (arr) { return arr[Math.floor(Math.random() * arr.length)]; };

  // Reasonable random defaults: prefer common bin counts, tight-ish range,
  // modest kernel width so smoothing shows without being extreme. Bin values
  // must match one of the <select id="setupBins"> options (16/32/64/…).
  setEl('setupBins', randPick(['16', '32', '64']));
  setEl('setupBinsCustom', '');
  var lo = randPick([0, 0, 10, 50, 100]);
  var span = randPick([50, 100, 200, 500]);
  setEl('setupRangeMin', lo);
  setEl('setupRangeMax', lo + span);
  setEl('setupLiquidity', randPick([50000, 100000, 250000, 500000]));
  setEl('setupKernelWidth', randPick([0, 1, 2, 3]));

  // Center BMM belief on the midpoint so the initial trade doesn't blow through
  // the range.
  var mid = lo + span / 2;
  setEl('setupBmmMu0', mid);
  setEl('setupBmmSigma0', Math.round(span / 6));

  // Fire the same code path a user would.
  if (typeof createMarket === 'function') {
    try { createMarket(); }
    catch (e) { _autoplayRecordError('create-market', e && e.message ? e.message : String(e)); }
  }
}

// ============================================================
// TRADER DEFINITION — for the "auto-define fresh traders" mode
// ============================================================
function _autoplayDefineTraders(cfg) {
  var count = Math.max(2, Math.min(24, cfg.traderCount || 6));
  var seed = Math.max(1000, cfg.traderSeed || 50000);
  var basisNames = ['Alice', 'Bob', 'Charlie', 'Dana', 'Eli', 'Farah', 'Gus', 'Hana',
                    'Ivan', 'Jules', 'Kai', 'Lila', 'Mira', 'Noah', 'Omar', 'Pia',
                    'Quinn', 'Ravi', 'Sara', 'Theo', 'Uma', 'Vera', 'Will', 'Zoe'];
  for (var i = 0; i < count; i++) {
    var name = basisNames[i] || ('Trader-' + (i + 1));
    // Skip if already exists
    var exists = false;
    for (var j = 0; j < traderRegistry.length; j++) if (traderRegistry[j].name === name) { exists = true; break; }
    if (exists) continue;
    // Randomize seed by ±30% so wallets aren't identical.
    var bal = Math.round(seed * (0.7 + Math.random() * 0.6));
    traderRegistry.push({ name: name, balance: bal });
    if (dualMarket && dualMarket.initialized) dualMarket.addTrader(name, bal);
    autoplayDefinedTraders.push(name);
  }
  if (typeof saveTraderRegistry === 'function') saveTraderRegistry();
  if (typeof renderTraderList === 'function') renderTraderList();
  if (typeof updateTraderSelectors === 'function') updateTraderSelectors();
}

// ============================================================
// FORM CONFIG
// ============================================================
function _autoplayReadConfig() {
  var interval = parseInt(_autoplayField('autoplayInterval', 900), 10);
  var duration = _autoplayField('autoplayDuration', '');
  var durationSec = duration === '' || duration == null ? 0 : Math.max(0, parseInt(duration, 10) || 0);
  var resolveMode = _autoplayField('autoplayResolveMode', 'concentrated');
  var tradersMode = _autoplayField('autoplayTradersMode', 'existing');
  var traderCount = parseInt(_autoplayField('autoplayTraderCount', 6), 10);
  var traderSeed = parseFloat(_autoplayField('autoplayTraderSeed', 50000));

  var allow = {
    buy:      _autoplayChecked('autoplayAllowBuy'),
    sell:     _autoplayChecked('autoplayAllowSell'),
    addLp:    _autoplayChecked('autoplayAllowAddLp'),
    removeLp: _autoplayChecked('autoplayAllowRemoveLp'),
    topUp:    _autoplayChecked('autoplayAllowTopUp'),
    resolve:  _autoplayChecked('autoplayAllowResolve'),
  };

  if (!interval || interval < 120) return { error: 'Interval must be at least 120 ms' };
  if (!allow.buy && !allow.sell && !allow.addLp && !allow.removeLp && !allow.topUp) {
    return { error: 'Enable at least one non-resolve action' };
  }
  if (resolveMode !== 'random' && resolveMode !== 'concentrated') resolveMode = 'concentrated';
  if (tradersMode !== 'existing' && tradersMode !== 'define') tradersMode = 'existing';

  return {
    interval: interval,
    durationSec: durationSec,
    resolveMode: resolveMode,
    tradersMode: tradersMode,
    traderCount: traderCount,
    traderSeed: traderSeed,
    allow: allow,
  };
}
function _autoplayField(id, def) {
  var el = document.getElementById(id);
  return el ? el.value : def;
}
function _autoplayChecked(id) {
  var el = document.getElementById(id);
  return el ? !!el.checked : false;
}

// ============================================================
// SUMMARY MODAL
// ============================================================
function _autoplayShowSummary(reason) {
  var modal = document.getElementById('autoplaySummaryModal');
  if (!modal) return;

  var elapsedMs = Date.now() - autoplayState.startedAt;
  var elapsedSec = Math.round(elapsedMs / 100) / 10;

  var titleEl = document.getElementById('autoplaySummaryTitle');
  var subEl = document.getElementById('autoplaySummarySub');
  if (titleEl) {
    if (reason === 'user') titleEl.textContent = 'Autoplay stopped by user';
    else if (reason === 'duration') titleEl.textContent = 'Autoplay duration reached';
    else if (reason === 'duration-resolve') titleEl.textContent = 'Autoplay finished — market resolved at duration';
    else if (reason === 'duration-noop') titleEl.textContent = 'Autoplay duration reached (no resolve)';
    else if (reason === 'resolve') titleEl.textContent = 'Autoplay finished — market resolved';
    else titleEl.textContent = 'Autoplay finished';
  }
  if (subEl) {
    subEl.textContent = _autoplayFmt(autoplayState.actionsCount) + ' actions in ' + elapsedSec + 's · ' +
      (autoplayState.errors.length ? autoplayState.errors.length + ' unexpected error(s)' : 'no unexpected errors');
  }

  var stats = document.getElementById('autoplaySummaryStats');
  if (stats) {
    var by = autoplayState.byType;
    stats.innerHTML =
      _autoplayStatCard('Buy',       by.buy) +
      _autoplayStatCard('Sell',      by.sell) +
      _autoplayStatCard('Add LP',    by.addLp) +
      _autoplayStatCard('Remove LP', by.removeLp) +
      _autoplayStatCard('Top up',    by.topUp) +
      _autoplayStatCard('Resolve',   by.resolve) +
      _autoplayStatCard('Skipped',   by.skip);
  }

  var countEl = document.getElementById('autoplaySummaryErrorCount');
  if (countEl) countEl.textContent = '(' + autoplayState.errors.length + ')';

  var errBody = document.getElementById('autoplaySummaryErrors');
  if (errBody) {
    if (!autoplayState.errors.length) {
      errBody.innerHTML = '<div class="autoplay-summary-empty">No unexpected errors during the run.</div>';
    } else {
      var html = '';
      for (var i = 0; i < autoplayState.errors.length; i++) {
        var e = autoplayState.errors[i];
        var ts = _autoplayTsAt(e.t);
        html += '<div class="autoplay-summary-err">' +
                '<span class="autoplay-summary-err-time">' + ts + '</span>' +
                '<span class="autoplay-summary-err-body"><b>' + _autoplayEscape(e.action) + '</b> — ' +
                _autoplayEscape(e.message) + '</span>' +
                '</div>';
      }
      errBody.innerHTML = html;
    }
  }

  modal.classList.add('is-open');
  modal.setAttribute('aria-hidden', 'false');
}

function closeAutoplaySummary() {
  var modal = document.getElementById('autoplaySummaryModal');
  if (!modal) return;
  modal.classList.remove('is-open');
  modal.setAttribute('aria-hidden', 'true');
}

function _autoplayStatCard(label, val) {
  return '<div class="autoplay-summary-stat">' +
    '<div class="autoplay-summary-stat-value">' + _autoplayFmt(val || 0) + '</div>' +
    '<div class="autoplay-summary-stat-label">' + label + '</div>' +
    '</div>';
}
function _autoplayTsAt(ms) {
  var s = Math.floor(ms / 1000);
  var mm = Math.floor(s / 60);
  var ss = s % 60;
  var ms3 = ms % 1000;
  return (mm > 0 ? (mm + 'm' + (ss < 10 ? '0' : '') + ss + 's') : (ss + 's')) +
         '.' + (ms3 < 100 ? (ms3 < 10 ? '00' + ms3 : '0' + ms3) : ms3);
}
function _autoplayEscape(s) {
  return String(s || '').replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}
function _autoplayFmt(n) {
  if (typeof formatCompact === 'function') return formatCompact(n);
  return String(n);
}
