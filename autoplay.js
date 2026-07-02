// ============================================================
// DekantPM Comparison — Autoplay
// ------------------------------------------------------------
// Self-driving population that hands-free exercises the current dual-engine
// (SMK + BMM) market so both engines' behaviour emerges side by side. Loaded
// LAST; only *reads* shared globals (dualMarket, marketCreated, traderRegistry)
// and *calls* existing helpers (createMarket, resolveMarket, switchMainTab,
// showToast, showConfirmModal, ...). It never mutates other modules.
//
// Market model reminder: `dualMarket` is a DualMarket whose two engines are
// `dualMarket.smk` and `dualMarket.bmm`; each trader has `smkWallet` /
// `bmmWallet`; per-bin token holdings live at
// `dualMarket.smk.traderHoldings[name].holdings` (and same for `.bmm`).
// ============================================================
'use strict';

// --- module-scoped state ---
var autoplayState = {
  running: false,
  cfg: null,            // frozen snapshot of the setup form when Start was pressed
  timer: null,          // setTimeout handle for the next action tick
  durationTimer: null,  // setTimeout handle for the duration cap
  elapsedTimer: null,   // setInterval handle for the floating-bar clock + progress
  startedAt: 0,
  actionsCount: 0,
  byType: { buy: 0, sell: 0, addLp: 0, removeLp: 0, topUp: 0, resolve: 0, skip: 0 },
  errors: [],           // [{ t: msSinceStart, action, message }]
  stickyTrader: null,   // name — occasionally reused for a small burst of actions
  stickyLeft: 0,        // how many more actions to force the sticky trader for
  finishedByResolve: false,
  durationExpired: false,
  sentiment: 0,         // slow random-walk that clusters buy centers (realism)
  mintedCount: 0,       // # of new traders minted via behaviour-mode remainder
  // cached market dimensions (fixed for the duration of a run)
  rangeMin: 0, rangeMax: 1, span: 1, N: 2, binWidth: 1, minSigma: 0.01, maxSigma: 0.5,
  // optional trade-target band (absolute value units; null = whole axis)
  tradeLo: null, tradeHi: null,
  // trader⇄LP separation: role map for the run (empty when disabled)
  separateLp: false, traderRoles: {},
};

// Traders auto-defined by the "define" mode; tracked so the count is bounded.
var autoplayDefinedTraders = [];

// ============================================================
// SETUP — form wiring
// ============================================================
document.addEventListener('DOMContentLoaded', function () {
  var modeSel = document.getElementById('autoplayTradersMode');
  if (modeSel) modeSel.addEventListener('change', _autoplaySyncTraderModeUi);
  _autoplaySyncTraderModeUi();

  // Live-recompute the "new-trader" remainder as the user edits per-trader shares.
  var list = document.getElementById('autoplayTraderProbList');
  if (list) list.addEventListener('input', function (e) {
    if (e.target && e.target.getAttribute && e.target.getAttribute('data-trader') != null) {
      _autoplayUpdateTraderProbRemainder();
    }
  });
  autoplaySyncBehaviorUi();

  // Market-creation controls: enable each range bound's input with its checkbox,
  // and reveal the kernel value input only in the modes that need it.
  ['autoplayBinsMinOn', 'autoplayBinsMaxOn', 'autoplayLiqMinOn', 'autoplayLiqMaxOn'].forEach(function (id) {
    var cb = document.getElementById(id);
    if (cb) cb.addEventListener('change', autoplaySyncRangeUi);
  });
  autoplaySyncRangeUi();
  autoplaySyncKernelUi();
  autoplaySyncTradeRangeUi();

  // The market-creation form is inert while a market is active (unless bypass is
  // on). Recompute that lock state whenever the user engages the autoplay card,
  // so it always reflects the live market without polling.
  autoplaySyncMarketFormState();
  var card = document.querySelector('.autoplay-card');
  if (card) {
    card.addEventListener('mouseenter', autoplaySyncMarketFormState);
    card.addEventListener('focusin', autoplaySyncMarketFormState);
  }
});

// Enable each range bound's number input only when its Min/Max box is ticked.
function autoplaySyncRangeUi() {
  var pairs = [
    ['autoplayBinsMinOn', 'autoplayBinsMin'], ['autoplayBinsMaxOn', 'autoplayBinsMax'],
    ['autoplayLiqMinOn', 'autoplayLiqMin'],   ['autoplayLiqMaxOn', 'autoplayLiqMax'],
  ];
  for (var i = 0; i < pairs.length; i++) {
    var cb = document.getElementById(pairs[i][0]);
    var inp = document.getElementById(pairs[i][1]);
    if (cb && inp) inp.disabled = !cb.checked;
  }
}

// Show/hide the trade-target-range box and switch its unit label (% vs value).
function autoplaySyncTradeRangeUi() {
  var on = _autoplayChecked('autoplayTradeRangeOn');
  var box = document.getElementById('autoplayTradeRangeBox');
  if (box) box.style.display = on ? '' : 'none';
  var mode = _autoplayField('autoplayTradeRangeMode', 'percent');
  var unit = document.getElementById('autoplayTradeRangeUnit');
  if (unit) unit.textContent = (mode === 'percent') ? '%' : 'value';
  var mn = document.getElementById('autoplayTradeRangeMin');
  var mx = document.getElementById('autoplayTradeRangeMax');
  if (mode === 'percent') { if (mn) mn.placeholder = '0'; if (mx) mx.placeholder = '100'; }
  else { if (mn) mn.placeholder = 'min'; if (mx) mx.placeholder = 'max'; }
}

// The market-creation form is only used when autoplay builds a fresh market.
// While a market is active it is dimmed + disabled (continued as-is), unless the
// user flips the "Bypass active market" switch — which turns starting autoplay
// into a destructive replace and shows a red warning.
function autoplaySyncMarketFormState() {
  var section = document.getElementById('autoplayMktSection');
  if (!section) return;
  var hasMarket = !!(typeof dualMarket !== 'undefined' && dualMarket && dualMarket.initialized);
  var isResolved = hasMarket && dualMarket.smk && dualMarket.smk.resolved;
  var isActive = hasMarket && !isResolved;

  var bypassRow = document.getElementById('autoplayMktBypassRow');
  if (bypassRow) bypassRow.style.display = isActive ? '' : 'none';
  // Bypass only makes sense against an active market; clear it otherwise so a
  // stale check can't silently arm a destructive replace on the next market.
  var bypassEl = document.getElementById('autoplayMktBypass');
  if (!isActive && bypassEl) bypassEl.checked = false;
  var bypass = !!(bypassEl && bypassEl.checked);

  var locked = isActive && !bypass;
  section.classList.toggle('is-locked', locked);
  section.classList.toggle('is-bypass', isActive && bypass);
  _autoplaySetMktBodyDisabled(locked);
  if (!locked) {
    autoplaySyncRangeUi();
    autoplaySyncKernelUi();
  }

  var activeHint = document.getElementById('autoplayMktActiveHint');
  if (activeHint) activeHint.style.display = locked ? '' : 'none';
  var dangerHint = document.getElementById('autoplayMktBypassHint');
  if (dangerHint) dangerHint.style.display = (isActive && bypass) ? '' : 'none';
}

// Disable/enable every control inside the market-creation body.
function _autoplaySetMktBodyDisabled(disabled) {
  var body = document.getElementById('autoplayMktBody');
  if (!body) return;
  var ctrls = body.querySelectorAll('input, select, button');
  for (var i = 0; i < ctrls.length; i++) ctrls[i].disabled = !!disabled;
}

// Show the kernel-width value input only for the non-random modes.
function autoplaySyncKernelUi() {
  var mode = _autoplayField('autoplayKernelMode', 'random');
  var inp = document.getElementById('autoplayKernelValue');
  if (inp) {
    inp.style.display = (mode === 'random') ? 'none' : '';
    inp.placeholder = (mode === 'percent') ? '% (e.g. 5)' : 'bins (e.g. 3)';
  }
}

function _autoplaySyncTraderModeUi() {
  var mode = _autoplayField('autoplayTradersMode', 'existing');
  var show = mode === 'define';
  var cg = document.getElementById('autoplayTraderCountGroup');
  var sg = document.getElementById('autoplayTraderSeedGroup');
  if (cg) cg.style.display = show ? '' : 'none';
  if (sg) sg.style.display = show ? '' : 'none';
}

// Show/hide the behaviour-flow box and the nested trader-probability box.
function autoplaySyncBehaviorUi() {
  var on = _autoplayChecked('autoplayBehaviorMode');
  var box = document.getElementById('autoplayBehaviorBox');
  if (box) box.style.display = on ? '' : 'none';

  var tpOn = _autoplayChecked('autoplayTraderProbMode');
  var tpBox = document.getElementById('autoplayTraderProbBox');
  if (tpBox) tpBox.style.display = (on && tpOn) ? '' : 'none';

  // Build the per-trader rows the first time trader-prob mode is enabled
  // (preserves the user's edits on subsequent toggles).
  if (on && tpOn) {
    var listEl = document.getElementById('autoplayTraderProbList');
    if (listEl && !listEl.querySelector('input[data-trader]')) autoplayRebuildTraderProbs();
    else _autoplayUpdateTraderProbRemainder();
  }
}

// (Re)build the per-trader probability rows from the current trader registry,
// preserving any values the user already typed (keyed by trader name).
function autoplayRebuildTraderProbs() {
  var list = document.getElementById('autoplayTraderProbList');
  if (!list) return;
  var reg = (typeof traderRegistry !== 'undefined' && traderRegistry) ? traderRegistry : [];
  var names = reg.map(function (t) { return t.name; });

  var prev = {};
  var existing = list.querySelectorAll('input[data-trader]');
  for (var k = 0; k < existing.length; k++) prev[existing[k].getAttribute('data-trader')] = existing[k].value;

  if (!names.length) {
    list.innerHTML = '<div class="autoplay-traderprob-empty">No traders defined yet &mdash; add traders on the Traders card (or use &ldquo;Auto-define fresh traders&rdquo;), then rebuild.</div>';
    _autoplayUpdateTraderProbRemainder();
    return;
  }

  var even = (Math.floor(100 / names.length) / 100); // even split, 2dp
  var html = '';
  for (var i = 0; i < names.length; i++) {
    var nm = names[i];
    var val = (prev[nm] != null) ? prev[nm] : even.toFixed(2);
    html += '<div class="autoplay-traderprob-row">' +
      '<span class="autoplay-traderprob-name">' + _autoplayEscape(nm) + '</span>' +
      '<input type="number" class="control-input" data-trader="' + _autoplayEscape(nm) + '" value="' + val + '" min="0" max="1" step="0.05">' +
      '</div>';
  }
  list.innerHTML = html;
  _autoplayUpdateTraderProbRemainder();
}

// Live readout: remaining "new-trader" chance + over-1 warning.
function _autoplayUpdateTraderProbRemainder() {
  var list = document.getElementById('autoplayTraderProbList');
  var remEl = document.getElementById('autoplayTraderProbRemainder');
  var errEl = document.getElementById('autoplayTraderProbError');
  if (!list) return;
  var sum = 0;
  var inputs = list.querySelectorAll('input[data-trader]');
  for (var i = 0; i < inputs.length; i++) {
    var v = parseFloat(inputs[i].value);
    if (!isNaN(v) && v > 0) sum += v;
  }
  var rem = 1 - sum;
  if (remEl) remEl.textContent = 'New-trader chance: ' + (rem > 1e-9 ? rem.toFixed(2) : '0.00');
  if (errEl) errEl.textContent = (sum > 1 + 1e-9) ? ('Shares sum to ' + sum.toFixed(2) + ' (> 1) — reduce before starting') : '';
}

// ============================================================
// LIFECYCLE — start / stop
// ============================================================
function startAutoplay() {
  if (autoplayState.running) return; // guard against double-clicks
  var cfg = _autoplayReadConfig();
  if (cfg.error) return showToast(cfg.error, 'error');

  // Market state:
  //   (a) no market       → build a fresh one from these settings, then run
  //   (b) resolved        → confirm before discarding, then build a fresh one
  //   (c) active + bypass → confirm the destructive replace, then build fresh
  //   (d) active          → continue from the current state (settings ignored)
  var hasMarket = !!(dualMarket && dualMarket.initialized);
  var isResolved = hasMarket && dualMarket.smk && dualMarket.smk.resolved;
  var isActive = hasMarket && !isResolved;
  var bypass = _autoplayChecked('autoplayMktBypass');
  var buildFresh = !hasMarket || isResolved || (isActive && bypass);

  if (buildFresh) {
    if (cfg.marketError) return showToast(cfg.marketError, 'error');
    var doBuild = function () {
      _autoplayEnsureMarket(cfg);
      if (!dualMarket || !dualMarket.initialized || (dualMarket.smk && dualMarket.smk.resolved)) {
        return showToast('Autoplay: failed to build a fresh market — check the values.', 'error');
      }
      _autoplayBegin(cfg);
    };
    if (isResolved) {
      _autoplayConfirm('Replace resolved market?',
        'The current market is already resolved. Autoplay will discard it and build a fresh market to run on. Continue?',
        doBuild);
    } else if (isActive && bypass) {
      _autoplayConfirm('Discard the ACTIVE market?',
        'Bypass is on. Autoplay will DISCARD the running market — all its trades and LP positions — and build a fresh one from these settings. This cannot be undone. Continue?',
        doBuild);
    } else {
      doBuild(); // no market yet — nothing to discard
    }
    return;
  }

  // Continuing an active market: its creation settings are ignored, but an
  // *exact* trade-target band that falls outside the live range is impossible.
  if (cfg.tradeRange && cfg.tradeRange.on && cfg.tradeRange.mode === 'exact') {
    var e = dualMarket.smk;
    if (cfg.tradeRange.min < e.rangeMin || cfg.tradeRange.max > e.rangeMax) {
      return showToast('Trade target range [' + cfg.tradeRange.min + ', ' + cfg.tradeRange.max +
        '] is outside the active market range [' + e.rangeMin + ', ' + e.rangeMax +
        ']. Adjust it, switch to “% of range”, or enable “Bypass active market” to build fresh.', 'error');
    }
  }

  _autoplayBegin(cfg);
}

// Confirm via the app modal when available, else a native confirm.
function _autoplayConfirm(title, body, onYes) {
  if (typeof showConfirmModal === 'function') showConfirmModal(title, body, onYes);
  else if (window.confirm(title + '\n\n' + body)) onYes();
}

function _autoplayBegin(cfg) {
  // Optionally seed a fresh trader population.
  autoplayDefinedTraders = [];
  if (cfg.tradersMode === 'define') _autoplayDefineTraders(cfg);

  // Sanity: we must have at least one non-Creator trader to act as.
  var live = _autoplayLiveTraders();
  if (!live.length) {
    var seedName = 'AutoTrader-1';
    var seed = cfg.traderSeed || 50000;
    traderRegistry.push({ name: seedName, balance: seed });
    if (typeof saveTraderRegistry === 'function') saveTraderRegistry();
    if (dualMarket && dualMarket.initialized) dualMarket.addTrader(seedName, seed);
    autoplayDefinedTraders.push(seedName);
    if (typeof renderTraderList === 'function') renderTraderList();
    if (typeof updateTraderSelectors === 'function') updateTraderSelectors();
  }

  _autoplayCacheDims();

  // Resolve the optional trade-target band (now that market dims are known) and
  // the trader⇄LP role split for this run.
  autoplayState.tradeLo = null;
  autoplayState.tradeHi = null;
  if (cfg.tradeRange && cfg.tradeRange.on) {
    var band = _autoplayResolveBand(cfg.tradeRange);
    if (band) { autoplayState.tradeLo = band.lo; autoplayState.tradeHi = band.hi; }
  }
  autoplayState.separateLp = !!cfg.separateLpTraders;
  _autoplayInitRoles();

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
  autoplayState.sentiment = (autoplayState.tradeLo != null)
    ? (autoplayState.tradeLo + autoplayState.tradeHi) / 2
    : (autoplayState.rangeMin + autoplayState.rangeMax) / 2;
  autoplayState.mintedCount = 0;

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

  autoplayState.timer = setTimeout(_autoplayLoopTick, Math.max(120, cfg.interval - 300));
}

function stopAutoplay(reason) {
  if (!autoplayState.running) return;
  autoplayState.running = false;
  if (autoplayState.timer)         { clearTimeout(autoplayState.timer);         autoplayState.timer = null; }
  if (autoplayState.durationTimer) { clearTimeout(autoplayState.durationTimer); autoplayState.durationTimer = null; }
  if (autoplayState.elapsedTimer)  { clearInterval(autoplayState.elapsedTimer); autoplayState.elapsedTimer = null; }
  _autoplayCloseBar();
  _autoplayLockUi(false);
  _autoplayShowSummary(reason || 'stop');
  // The market may now be resolved (or freshly built) — refresh the form lock.
  autoplaySyncMarketFormState();
}

// User-triggered resolve mid-run (independent of duration). Uses the chosen mode.
function autoplayResolveNow() {
  if (!autoplayState.running) return;
  _autoplaySetStatus('Resolving now…');
  var ok = _autoplayDoResolve(autoplayState.cfg.resolveMode);
  if (ok) autoplayState.finishedByResolve = true;
  stopAutoplay(ok ? 'resolve' : 'resolve-error');
}

// ============================================================
// MAIN LOOP
// ============================================================
function _autoplayLoopTick() {
  if (!autoplayState.running) return;

  // Market was resolved (by us, or externally) — end cleanly.
  if (!dualMarket || !dualMarket.initialized || (dualMarket.smk && dualMarket.smk.resolved)) {
    autoplayState.finishedByResolve = !!(dualMarket && dualMarket.smk && dualMarket.smk.resolved);
    stopAutoplay('resolve');
    return;
  }

  // Duration expired: resolve once if allowed, otherwise stop.
  if (autoplayState.durationExpired) {
    if (autoplayState.cfg.allow.resolve) {
      var okd = _autoplayDoResolve(autoplayState.cfg.resolveMode);
      if (okd) autoplayState.finishedByResolve = true;
      stopAutoplay(okd ? 'duration-resolve' : 'duration-noop');
    } else {
      stopAutoplay('duration');
    }
    return;
  }

  try {
    if (autoplayState.cfg.behaviorMode) _autoplayBehaviorTick();
    else _autoplayDoOneAction();
  } catch (e) {
    _autoplayRecordError('runtime', e && e.message ? e.message : String(e));
  }

  // Next tick with ±15% jitter so it feels less mechanical.
  var base = autoplayState.cfg.interval;
  var jitter = base * (0.85 + Math.random() * 0.3);
  autoplayState.timer = setTimeout(_autoplayLoopTick, Math.max(120, Math.round(jitter)));
}

function _autoplayDoOneAction() {
  var choices = _autoplayFeasibleActions();
  if (!choices.length) {
    autoplayState.byType.skip++;
    _autoplaySetStatus('Nothing feasible right now — waiting.');
    return;
  }
  var pick = _autoplayWeightedPick(choices);
  var trader = _autoplayPickTrader(pick.action);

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
// BEHAVIOUR-FLOW TICK (probability-driven; actions independent → simultaneous)
// ============================================================
// Each interval, every action rolls its own chance independently. Several may
// fire in one interval, or none. Feasibility still guards every action, and the
// acting trader is chosen either by per-trader probability (if enabled) or the
// normal random/sticky picker. Top-up & resolution stay on standard paths
// (low-cash detection + duration/button) since neither maps to a per-tick chance.
function _autoplayBehaviorTick() {
  var p = autoplayState.cfg.behaviorProbs;
  var did = 0;
  did += _autoplayBehaviorMaybe('buy', p.buy);
  did += _autoplayBehaviorMaybe('sell', p.sell);
  did += _autoplayBehaviorMaybe('addLp', p.addLp);
  did += _autoplayBehaviorMaybe('removeLp', p.removeLp);
  if (!did) {
    autoplayState.byType.skip++;
    _autoplaySetStatus('No action this interval (behaviour flow).');
  }
}

function _autoplayBehaviorMaybe(action, prob) {
  if (!(prob > 0) || Math.random() >= prob) return 0;
  var trader = _autoplayPickActor(action);
  if (!trader) return 0;
  if (!_autoplayTraderCanDo(trader, action)) return 0;
  switch (action) {
    case 'buy':      _autoplaySetBarTone('buy');  _autoplayGoto('distribution'); _autoplayDoBuy(trader);      break;
    case 'sell':     _autoplaySetBarTone('sell'); _autoplayGoto('selling');      _autoplayDoSell(trader);     break;
    case 'addLp':    _autoplaySetBarTone('lp');   _autoplayGoto('lp');           _autoplayDoAddLp(trader);    break;
    case 'removeLp': _autoplaySetBarTone('lp');   _autoplayGoto('lp');           _autoplayDoRemoveLp(trader); break;
    default: return 0;
  }
  return 1;
}

// Choose the acting trader: by per-trader probability in behaviour+traderProb
// mode, otherwise the normal eligible-random-with-sticky picker.
function _autoplayPickActor(action) {
  if (autoplayState.cfg.behaviorMode && autoplayState.cfg.traderProbMode) {
    return _autoplayPickByProb(action);
  }
  return _autoplayPickTrader(action);
}

// Roll across the frozen per-trader distribution. A hit on an existing trader
// returns that name (the caller re-checks feasibility). A hit in the leftover
// remainder mints a brand-new trader for cash actions (buy/addLp); for
// sell/removeLp a fresh trader has nothing to act on, so we skip instead.
function _autoplayPickByProb(action) {
  var probs = autoplayState.cfg.traderProbs || [];
  var r = Math.random();
  var cum = 0;
  for (var i = 0; i < probs.length; i++) {
    cum += probs[i].p;
    if (r < cum) {
      return dualMarket.traders[probs[i].name] ? probs[i].name : null;
    }
  }
  // remainder slice → mint a new trader (only useful for cash-funded actions)
  if (action === 'buy' || action === 'addLp') return _autoplayMintTrader(action === 'addLp' ? 'lp' : 'trader');
  return null;
}

function _autoplayRegistryHas(name) {
  for (var i = 0; i < traderRegistry.length; i++) if (traderRegistry[i].name === name) return true;
  return false;
}

// Mint a fresh, seeded trader mid-run (used by the trader-prob remainder). A
// safety cap prevents runaway population growth; past it, fall back to a random
// existing trader so the action can still proceed.
function _autoplayMintTrader(role) {
  if (autoplayState.mintedCount >= 100) {
    var live = _autoplayLiveTraders();
    return live.length ? live[Math.floor(Math.random() * live.length)] : null;
  }
  var seed = (autoplayState.cfg && autoplayState.cfg.traderSeed) ? autoplayState.cfg.traderSeed : 50000;
  var n = 1, name;
  do { name = 'Auto-' + (autoplayState.mintedCount + n); n++; } while (dualMarket.traders[name] || _autoplayRegistryHas(name));
  traderRegistry.push({ name: name, balance: seed });
  if (dualMarket && dualMarket.initialized && !dualMarket.traders[name]) dualMarket.addTrader(name, seed);
  // Under trader⇄LP separation, a minted trader inherits the role its action needs.
  if (autoplayState.separateLp) autoplayState.traderRoles[name] = (role === 'lp') ? 'lp' : 'trader';
  autoplayState.mintedCount++;
  autoplayDefinedTraders.push(name);
  if (typeof saveTraderRegistry === 'function') saveTraderRegistry();
  if (typeof renderTraderList === 'function') renderTraderList();
  if (typeof updateTraderSelectors === 'function') updateTraderSelectors();
  _autoplaySetStatus('Minted new trader ' + name);
  return name;
}

// ============================================================
// ACTION FEASIBILITY & PICKING
// ============================================================
function _autoplayFeasibleActions() {
  var allow = autoplayState.cfg.allow;
  var out = [];

  if (allow.buy      && _autoplayAnyTraderHasCash(500, 'buy'))     out.push({ action: 'buy',      weight: 40 });
  if (allow.sell     && _autoplayAnyTraderHasLots('sell'))         out.push({ action: 'sell',     weight: 30 });
  if (allow.addLp    && _autoplayAnyTraderHasCash(1000, 'addLp'))  out.push({ action: 'addLp',    weight: 8 });
  if (allow.removeLp && _autoplayAnyTraderHasLpShares('removeLp')) out.push({ action: 'removeLp', weight: 6 });
  if (allow.topUp    && _autoplayAnyTraderLowOnCash())              out.push({ action: 'topUp',    weight: 12 });

  // Resolve is a *rare, late* random action — otherwise it fires only on
  // duration-expiry or the Resolve-now button. Guards against resolving early.
  if (allow.resolve && _autoplayIsLateInRun()) out.push({ action: 'resolve', weight: 4 });

  return out;
}

function _autoplayIsLateInRun() {
  if (!autoplayState.cfg.durationSec) return false;
  var elapsed = (Date.now() - autoplayState.startedAt) / 1000;
  return elapsed > 0.9 * autoplayState.cfg.durationSec;
}

function _autoplayWeightedPick(choices) {
  var total = 0, i;
  for (i = 0; i < choices.length; i++) total += choices[i].weight;
  var r = Math.random() * total;
  for (i = 0; i < choices.length; i++) { r -= choices[i].weight; if (r <= 0) return choices[i]; }
  return choices[choices.length - 1];
}

function _autoplayPickTrader(action) {
  // Sticky-trader bias: reuse the same trader for a small burst of actions.
  if (autoplayState.stickyLeft > 0 && autoplayState.stickyTrader &&
      _autoplayTraderCanDo(autoplayState.stickyTrader, action)) {
    autoplayState.stickyLeft--;
    return autoplayState.stickyTrader;
  }

  var candidates = _autoplayLiveTraders().filter(function (n) { return _autoplayTraderCanDo(n, action); });
  if (!candidates.length) return null;

  var pick = candidates[Math.floor(Math.random() * candidates.length)];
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
  if (!_autoplayRoleAllows(name, action)) return false;
  var minCash = Math.min(t.smkWallet, t.bmmWallet);
  switch (action) {
    case 'buy':      return minCash >= 500;
    case 'sell':     return _autoplayTraderHasLots(name);
    case 'addLp':    return minCash >= 1000;
    case 'removeLp': return _autoplayTraderHasLpShares(name);
    case 'topUp':    return minCash < 5000;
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
  var st = autoplayState;

  // Buys are centered inside the optional trade-target band (else the whole
  // axis). All spread scales to the band width so a narrow band stays inside it.
  var loB = (st.tradeLo != null) ? st.tradeLo : st.rangeMin;
  var hiB = (st.tradeHi != null) ? st.tradeHi : st.rangeMax;
  var bw = Math.max(st.binWidth, hiB - loB);

  // Sentiment random-walks so buys cluster → genuine concentration forms.
  st.sentiment = _apClamp(st.sentiment + (Math.random() - 0.5) * bw * 0.06, loB, hiB);
  var mu = _apClamp(st.sentiment + (Math.random() - 0.5) * bw * 0.4, loB, hiB);
  var sigma = _apClamp(bw * (0.10 + Math.random() * 0.22), st.minSigma, st.maxSigma);

  // Amount: 3–12% of the smaller wallet, capped $20k, floor $500.
  var frac = 0.03 + Math.random() * 0.09;
  var amount = Math.round(Math.max(500, Math.min(20000, minCash * frac)));
  if (amount > minCash) amount = Math.floor(minCash * 0.8);
  if (amount < 200) return;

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
  // Comparison keeps per-lot BMM state via dualMarket.getTraderLots — pick a lot
  // to unwind. This is a truer match to the existing selling.js flow than a
  // Gaussian sell would be, and it works cleanly with LS-LMSR solvency guards.
  var lots = [];
  try { lots = dualMarket.getTraderLots(name) || []; } catch (_e) { lots = []; }
  if (!lots.length) {
    // Fall back to a Gaussian sell if the BMM has no lot metadata (e.g. l2 side
    // holdings only). Uses the SMK holdings centroid as the μ.
    var total = _autoplayTraderHoldingsTotal(name);
    if (total <= 0.01) return;
    var st = autoplayState;
    if (Math.random() < 0.35) {
      _autoplaySetStatus(name + ' selling all positions');
      var rAll = dualMarket.sellAll(name);
      autoplayState.byType.sell++;
      autoplayState.actionsCount++;
      _autoplayHandleResult('sell', name, rAll);
      _autoplayBumpChip('sell');
    } else {
      var mu = _autoplayHoldingsCentroidMu(name);
      var sigma = _apClamp(st.minSigma + Math.random() * (st.maxSigma - st.minSigma), st.minSigma, st.maxSigma);
      var tokens = total * (0.3 + Math.random() * 0.55);
      _autoplaySetStatus(name + ' selling ' + _autoplayFmt(tokens) + ' tokens (μ=' + mu.toFixed(1) + ')');
      var rDist = dualMarket.distributionSell(name, mu, sigma, tokens);
      autoplayState.byType.sell++;
      autoplayState.actionsCount++;
      _autoplayHandleResult('sell', name, rDist);
      _autoplayBumpChip('sell');
    }
  } else {
    // Prefer the largest lot most of the time, but sometimes pick a random one.
    var lot = Math.random() < 0.7 ? lots[0] : lots[Math.floor(Math.random() * lots.length)];
    var lotFrac = 0.3 + Math.random() * 0.7;
    var lotAmt = Math.max(1, Math.round(lot.q * lotFrac));
    if (lotAmt > lot.q) lotAmt = lot.q;
    _autoplaySetStatus(name + ' selling ' + _autoplayFmt(lotAmt) + ' tokens (μ=' + lot.mu.toFixed(1) + ')');
    var rLot = dualMarket.distributionSell(name, lot.mu, lot.sigma, lotAmt);
    autoplayState.byType.sell++;
    autoplayState.actionsCount++;
    _autoplayHandleResult('sell', name, rLot);
    _autoplayBumpChip('sell');
  }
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
  var r;
  if (Math.random() < 0.4) {
    _autoplaySetStatus(name + ' removing all LP');
    r = dualMarket.removeLiquidity(name, maxNotional + 1); // remove-all (engine clamps)
  } else {
    var frac = 0.2 + Math.random() * 0.7;
    var amount = Math.round(Math.max(100, maxNotional * frac));
    if (amount > maxNotional) amount = Math.floor(maxNotional * 0.95);
    _autoplaySetStatus(name + ' removing LP: ' + _autoplayFmt(amount));
    r = dualMarket.removeLiquidity(name, amount);
  }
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
    if (traderRegistry[i].name === name) { traderRegistry[i].balance += amount; break; }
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
  if (ok) autoplayState.finishedByResolve = true;
  // Next loop tick notices smk.resolved and ends the run cleanly.
}

// Resolve the market. Uses the real dualMarket.resolve path so both engines
// settle atomically; also mirrors resolve.js's module-scoped state so the
// Resolve tab renders cleanly on the next re-open / tab switch.
function _autoplayDoResolve(mode) {
  if (!dualMarket || !dualMarket.initialized) return false;
  if (dualMarket.smk.resolved) return false;

  var value = (mode === 'random') ? _autoplayRandomResolveValue() : _autoplayConcentratedResolveValue();
  value = Math.round(value * 100) / 100;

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
  // without a NullReference. resolve.js declares them as `var` at top level,
  // so they exist as globals on `window`; assigning through `window.` avoids
  // a strict-mode ReferenceError if that script ever failed to load.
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
  var st = autoplayState;
  return st.rangeMin + Math.random() * st.span;
}

// Concentrated: sum per-bin token holdings across all traders (both engines)
// and pick a value inside the densest bin (with a little jitter). Falls back
// to random if nobody holds anything.
function _autoplayConcentratedResolveValue() {
  var st = autoplayState, N = st.N;
  var totals = new Array(N);
  for (var i = 0; i < N; i++) totals[i] = 0;
  var traderNames = Object.keys(dualMarket.traders || {});
  for (var ti = 0; ti < traderNames.length; ti++) {
    var nm = traderNames[ti];
    try {
      var smkH = dualMarket.smk.getTraderHoldingsOnGrid ? dualMarket.smk.getTraderHoldingsOnGrid(nm) : null;
      var bmmH = dualMarket.bmm.getTraderHoldingsOnGrid ? dualMarket.bmm.getTraderHoldingsOnGrid(nm) : null;
      for (var b = 0; b < N; b++) {
        if (smkH && typeof smkH[b] === 'number') totals[b] += smkH[b];
        if (bmmH && typeof bmmH[b] === 'number') totals[b] += bmmH[b];
      }
    } catch (_e) { /* silently skip a broken trader */ }
  }
  var maxIdx = -1, maxVal = -1;
  for (var k = 0; k < N; k++) if (totals[k] > maxVal) { maxVal = totals[k]; maxIdx = k; }
  if (maxIdx < 0 || maxVal <= 0) return st.rangeMin + Math.random() * st.span;

  var center = st.rangeMin + (maxIdx + 0.5) * st.binWidth;
  return _apClamp(center + (Math.random() - 0.5) * st.binWidth * 0.9, st.rangeMin, st.rangeMax);
}

// ============================================================
// RESULT HANDLING & ERRORS
// ============================================================
// Distinguish "expected refusals" (insufficient balance, no lot, etc.) — normal
// outcomes of a random pick — from unexpected errors (engine bug, sync
// divergence). Only unexpected ones surface in the summary.
var _AUTOPLAY_EXPECTED_ERROR_PATTERNS = [
  /insufficient/i, /invalid amount/i, /no.*positions?/i, /no.*lots?/i,
  /no tokens/i, /already exist/i, /unknown trader/i, /unknown user/i,
  /not initialized/i, /wallet/i, /balance/i, /outside 5 sigma/i, /market is resolved/i,
  // A Gaussian sell can over-allocate a bin the trader is short on, and a random
  // remove-all can hit the LS-LMSR solvency floor — both are normal refusals of a
  // random actor, not engine faults, so they must not read as "unexpected".
  /would go negative/i, /solvency/i, /no tokens available to sell/i,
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
  if (_autoplayIsExpectedError(msg)) return;
  _autoplayRecordError(action, msg + ' (trader: ' + trader + ')');
}
function _autoplayRecordError(action, message) {
  autoplayState.errors.push({ t: Date.now() - autoplayState.startedAt, action: action, message: message });
  _autoplayBumpChip('err');
}

// ============================================================
// UI PLUMBING — bar, lock, chips, progress, tab switching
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
function _autoplaySetBarTone(tone) {
  var bar = document.getElementById('autoplayBar');
  if (bar) bar.setAttribute('data-tone', tone || 'idle');
}
function _autoplayBumpChip(kind) {
  _autoplayRefreshChips();
  var idMap = {
    buy: 'autoplayChipBuy', sell: 'autoplayChipSell', addLp: 'autoplayChipAddLp',
    removeLp: 'autoplayChipRemoveLp', topUp: 'autoplayChipTopUp', err: 'autoplayChipErr',
  };
  var id = idMap[kind];
  if (!id) return;
  var el = document.getElementById(id);
  if (!el) return;
  var chip = el.closest ? el.closest('.autoplay-chip') : null;
  if (!chip) return;
  chip.classList.remove('is-bump');
  void chip.offsetWidth; // force reflow so the animation restarts
  chip.classList.add('is-bump');
}
function _autoplayRefreshChips() {
  var by = autoplayState.byType;
  var mapping = [
    ['autoplayChipBuy', by.buy || 0], ['autoplayChipSell', by.sell || 0],
    ['autoplayChipAddLp', by.addLp || 0], ['autoplayChipRemoveLp', by.removeLp || 0],
    ['autoplayChipTopUp', by.topUp || 0], ['autoplayChipErr', autoplayState.errors.length || 0],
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
    var mm = Math.floor(s / 60), ss = s % 60;
    el.textContent = mm > 0 ? (mm + 'm' + (ss < 10 ? '0' : '') + ss + 's') : (s + 's');
  }
  _autoplayTickProgress();
}

// Switch tabs by finding the tab button element (switchMainTab needs a real
// Element for its .active toggle). Force-enable trading tabs so autoplay can
// visit them even if the market was created outside the normal flow.
function _autoplayGoto(tabId) {
  var byId = ['tabDistribution', 'tabSelling', 'tabLp', 'tabResolve'];
  for (var i = 0; i < byId.length; i++) {
    var b = document.getElementById(byId[i]);
    if (b && b.disabled) b.disabled = false;
  }
  var tabs = document.querySelectorAll('#mainTabs .tab');
  var mapById = { setup: 0, distribution: 1, selling: 2, lp: 3, resolve: 4 };
  var idx = mapById[tabId];
  var btn = tabs[idx];
  if (!btn) return;
  if (typeof switchMainTab === 'function') switchMainTab(tabId, btn);
}

// ============================================================
// MARKET & TRADERS — helpers
// ============================================================
function _autoplayCacheDims() {
  var e = dualMarket.smk, st = autoplayState;
  st.rangeMin = e.rangeMin; st.rangeMax = e.rangeMax; st.span = e.rangeMax - e.rangeMin;
  st.N = e.N; st.binWidth = st.span / e.N;
  st.maxSigma = st.span / 2;
  st.minSigma = st.span / (e.N * 2);
}
function _autoplayLiveTraders() {
  if (!dualMarket || !dualMarket.traders) return [];
  var out = [];
  for (var name in dualMarket.traders) { if (name === 'Creator') continue; out.push(name); }
  return out;
}
function _autoplayAnyTraderHasCash(min, action) {
  var live = _autoplayLiveTraders();
  for (var i = 0; i < live.length; i++) {
    if (action && !_autoplayRoleAllows(live[i], action)) continue;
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
function _autoplayTraderHoldingsTotal(name) {
  var th = dualMarket.smk.traderHoldings[name];
  if (!th) return 0;
  var s = 0;
  for (var i = 0; i < th.holdings.length; i++) s += th.holdings[i];
  return s;
}
function _autoplayTraderHasLots(name) {
  try {
    var lots = dualMarket.getTraderLots(name);
    if (lots && lots.length > 0) return true;
  } catch (_e) { /* fall through */ }
  // Fallback: SMK holdings only (e.g. very early in a run before any BMM lot).
  return _autoplayTraderHoldingsTotal(name) > 0.01;
}
function _autoplayAnyTraderHasLots(action) {
  var live = _autoplayLiveTraders();
  for (var i = 0; i < live.length; i++) {
    if (action && !_autoplayRoleAllows(live[i], action)) continue;
    if (_autoplayTraderHasLots(live[i])) return true;
  }
  return false;
}
function _autoplayTraderHasLpShares(name) {
  var lp = dualMarket.smk.lpProviders[name];
  return !!(lp && lp.shares > 0);
}
function _autoplayAnyTraderHasLpShares(action) {
  var live = _autoplayLiveTraders();
  for (var i = 0; i < live.length; i++) {
    if (action && !_autoplayRoleAllows(live[i], action)) continue;
    if (_autoplayTraderHasLpShares(live[i])) return true;
  }
  return false;
}
function _autoplayHoldingsCentroidMu(name) {
  var th = dualMarket.smk.traderHoldings[name], st = autoplayState;
  if (!th) return (st.rangeMin + st.rangeMax) / 2;
  var sum = 0, wsum = 0;
  for (var i = 0; i < th.holdings.length; i++) {
    var c = st.rangeMin + (i + 0.5) * st.binWidth;
    sum += th.holdings[i]; wsum += th.holdings[i] * c;
  }
  return sum > 0 ? _apClamp(wsum / sum, st.rangeMin, st.rangeMax) : (st.rangeMin + st.rangeMax) / 2;
}
function _apClamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

// ============================================================
// TRADE-TARGET BAND & TRADER⇄LP ROLES
// ============================================================
// Resolve the optional trade band to absolute value units, clamped to the
// market range. Percent mode maps onto the live range (always inside); exact
// mode uses the values as-is. Returns null if it collapses to nothing.
function _autoplayResolveBand(tr) {
  var st = autoplayState;
  if (!tr || !tr.on || tr.min == null || tr.max == null) return null;
  var lo, hi;
  if (tr.mode === 'percent') {
    lo = st.rangeMin + (tr.min / 100) * st.span;
    hi = st.rangeMin + (tr.max / 100) * st.span;
  } else {
    lo = tr.min; hi = tr.max;
  }
  lo = _apClamp(lo, st.rangeMin, st.rangeMax);
  hi = _apClamp(hi, st.rangeMin, st.rangeMax);
  if (hi - lo <= 1e-9) return null;
  return { lo: lo, hi: hi };
}

// Assign a fixed role to every live trader when trader⇄LP separation is on.
// Roughly half become 'lp' (add/remove only) and half 'trader' (buy/sell only),
// with at least one of each when there are ≥2 traders. No-op when disabled.
function _autoplayInitRoles() {
  autoplayState.traderRoles = {};
  if (!autoplayState.separateLp) return;
  var arr = _autoplayLiveTraders();
  for (var i = arr.length - 1; i > 0; i--) { // Fisher–Yates shuffle
    var j = Math.floor(Math.random() * (i + 1));
    var tmp = arr[i]; arr[i] = arr[j]; arr[j] = tmp;
  }
  var half = Math.floor(arr.length / 2);
  for (var k = 0; k < arr.length; k++) autoplayState.traderRoles[arr[k]] = (k < half) ? 'lp' : 'trader';
  if (arr.length >= 2) { // guarantee both roles exist
    var hasLp = false, hasTr = false;
    for (var m = 0; m < arr.length; m++) {
      if (autoplayState.traderRoles[arr[m]] === 'lp') hasLp = true; else hasTr = true;
    }
    if (!hasLp) autoplayState.traderRoles[arr[0]] = 'lp';
    if (!hasTr) autoplayState.traderRoles[arr[arr.length - 1]] = 'trader';
  }
}

// Whether a trader's assigned role permits an action. When separation is off (or
// the trader is unroled) everything is allowed. Top-up & resolve suit both roles.
function _autoplayRoleAllows(name, action) {
  if (!autoplayState.separateLp) return true;
  var role = autoplayState.traderRoles[name];
  if (!role) return true;
  if (action === 'topUp' || action === 'resolve') return true;
  if (role === 'lp') return (action === 'addLp' || action === 'removeLp');
  return (action === 'buy' || action === 'sell'); // 'trader'
}

// ============================================================
// MARKET CREATION — for the "no market yet" / "replace resolved" / bypass paths
// ============================================================
// Comparison uses a fixed dual-engine model (SMK variant + BMM belief kind),
// so autoplay only exposes the top-level choices; every deeper BMM knob
// (μ₀, σ₀, s0, gamma, lambda, eta, qMax, reserveAlpha, mixture ops) is auto-
// picked from safe defaults so the form stays short.
function _autoplayEnsureMarket(cfg) {
  var setEl = function (id, val) { var el = document.getElementById(id); if (el) el.value = val; };
  var randPick = function (arr) { return arr[Math.floor(Math.random() * arr.length)]; };
  var randInt = function (a, b) { return Math.floor(a + Math.random() * (b - a + 1)); };
  var mkt = (cfg && cfg.market) || {};

  // ---- SMK variant (l2 / lmsr / lslmsr) — random if unspecified. ----
  var SMK_VARIANTS = ['l2', 'lmsr', 'lslmsr'];
  var smkVariant = (mkt.smkVariant && SMK_VARIANTS.indexOf(mkt.smkVariant) >= 0) ? mkt.smkVariant : randPick(SMK_VARIANTS);

  // ---- BMM belief kind (gen_exact / mixture) — random if unspecified. ----
  var BMM_KINDS = ['gen_exact', 'mixture'];
  var bmmBelief = (mkt.bmmBelief && BMM_KINDS.indexOf(mkt.bmmBelief) >= 0) ? mkt.bmmBelief : randPick(BMM_KINDS);

  // ---- Bins within [min,max] (each optional). Prefer standard, fast counts. ----
  var STD_BINS = [16, 32, 64, 128, 256];
  var SELECT_BINS = [16, 32, 64, 128, 256, 512, 1024];
  var binsBounded = !!(mkt.bins && (mkt.bins.min != null || mkt.bins.max != null));
  var bLo = (mkt.bins && mkt.bins.min != null) ? Math.round(mkt.bins.min) : 2;
  var bHi = (mkt.bins && mkt.bins.max != null) ? Math.round(mkt.bins.max) : 8192;
  if (bLo > bHi) { var _bt = bLo; bLo = bHi; bHi = _bt; }
  var N;
  if (!binsBounded) {
    N = randPick(STD_BINS);
  } else {
    var pool = STD_BINS.filter(function (b) { return b >= bLo && b <= bHi; });
    N = pool.length ? randPick(pool) : randInt(bLo, bHi);
  }
  N = Math.max(2, N);

  // ---- Liquidity within [min,max] (log-uniform when bounded; else standard). ----
  var STD_LIQ = [50000, 100000, 250000, 500000];
  var liqBounded = !!(mkt.liq && (mkt.liq.min != null || mkt.liq.max != null));
  var liquidity;
  if (!liqBounded) {
    liquidity = randPick(STD_LIQ);
  } else {
    var lLo = (mkt.liq.min != null) ? mkt.liq.min : 1000;
    var lHi = (mkt.liq.max != null) ? mkt.liq.max : 1e15;
    if (lLo > lHi) { var _lt = lLo; lLo = lHi; lHi = _lt; }
    var v = Math.exp(Math.log(lLo) + Math.random() * (Math.log(lHi) - Math.log(lLo)));
    liquidity = Math.max(1000, Math.round(v));
  }

  // ---- Value axis. Normally cosmetic-random, but when an EXACT trade-target
  //      band is set the range is generated to fully contain it (with padding),
  //      so traders' target band always fits. Percent bands map onto any range. ----
  var lo, span;
  var tr = cfg && cfg.tradeRange;
  if (tr && tr.on && tr.mode === 'exact' && tr.min != null && tr.max != null) {
    var pad = Math.max(1, (tr.max - tr.min) * 0.25);
    lo = Math.floor(tr.min - pad);
    var hiAxis = Math.ceil(tr.max + pad);
    if (hiAxis <= lo) hiAxis = lo + 1;
    span = hiAxis - lo;
  } else {
    lo = randPick([0, 0, 10, 50, 100]);
    span = randPick([50, 100, 200, 500]);
  }

  // ---- Kernel width: logical & clamped to the chosen bin count. Random/percent
  //      stay in a sane band so a stray huge W can't wreck settlement; an explicit
  //      "exact" is honoured up to N-1. ----
  var saneMax = Math.max(1, Math.floor(N / 4));
  var kmode = (mkt.kernel && mkt.kernel.mode) || 'random';
  var kval = (mkt.kernel && mkt.kernel.value != null) ? mkt.kernel.value : null;
  var kernelWidth;
  if (kmode === 'exact' && kval != null) {
    kernelWidth = Math.round(_apClamp(kval, 0, N - 1));
  } else if (kmode === 'percent' && kval != null) {
    kernelWidth = Math.round(_apClamp(kval / 100 * N, 0, saneMax));
  } else {
    kernelWidth = randInt(0, saneMax);
    if (kernelWidth === 0 && Math.random() < 0.7) kernelWidth = 1; // W=0 is rare
  }

  // ---- Write everything into the Setup form, then create via the real path so
  //      the market is built exactly as if the user had filled it in by hand. ----
  var binsCustomEl = document.getElementById('setupBinsCustom');
  if (SELECT_BINS.indexOf(N) >= 0) {
    setEl('setupBins', String(N));
    if (binsCustomEl) binsCustomEl.value = '';
  } else {
    setEl('setupBins', 'custom');
    if (binsCustomEl) binsCustomEl.value = String(N);
  }
  var bsel = document.getElementById('setupBins');
  if (bsel && typeof onBinsChange === 'function') onBinsChange(bsel);

  setEl('setupRangeMin', lo);
  setEl('setupRangeMax', lo + span);
  setEl('setupLiquidity', liquidity);
  setEl('setupKernelWidth', kernelWidth);
  setEl('setupTradeFeeBps', randPick([0, 0, 50, 100]));
  setEl('setupLpFeeSharePct', randPick([0, 50, 100]));
  setEl('setupRedemptionFeeBps', randPick([0, 0, 50]));

  // SMK variant + associated LS-LMSR sensitivity (if applicable).
  setEl('setupSmkVariant', smkVariant);
  if (typeof onSmkVariantChange === 'function') {
    var svEl = document.getElementById('setupSmkVariant');
    if (svEl) onSmkVariantChange(svEl);
  }
  if (smkVariant === 'lslmsr') setEl('setupLsSensitivity', randInt(20, 50));

  // BMM belief kind + safe default deep params. Belief mean is the range mid,
  // σ₀ ~ span/6 so 3σ stays inside the range.
  setEl('setupBmmBeliefKind', bmmBelief);
  if (typeof onBmmBeliefKindChange === 'function') {
    var beEl = document.getElementById('setupBmmBeliefKind');
    if (beEl) onBmmBeliefKindChange(beEl);
  }
  var mid = lo + span / 2;
  setEl('setupBmmMu0', mid);
  setEl('setupBmmSigma0', Math.max(1, Math.round(span / 6)));

  // Fire the real code path a user would.
  if (typeof createMarket === 'function') {
    try { createMarket(); }
    catch (e) { _autoplayRecordError('create-market', e && e.message ? e.message : String(e)); }
  }
}

// ============================================================
// TRADER DEFINITION — "auto-define fresh traders" mode
// ============================================================
function _autoplayDefineTraders(cfg) {
  var count = Math.max(2, Math.min(24, cfg.traderCount || 6));
  var seed = Math.max(1000, cfg.traderSeed || 50000);
  var basisNames = ['Alice', 'Bob', 'Charlie', 'Dana', 'Eli', 'Farah', 'Gus', 'Hana',
                    'Ivan', 'Jules', 'Kai', 'Lila', 'Mira', 'Noah', 'Omar', 'Pia',
                    'Quinn', 'Ravi', 'Sara', 'Theo', 'Uma', 'Vera', 'Will', 'Zoe'];
  for (var i = 0; i < count; i++) {
    var name = basisNames[i] || ('Trader-' + (i + 1));
    var exists = false;
    for (var j = 0; j < traderRegistry.length; j++) if (traderRegistry[j].name === name) { exists = true; break; }
    if (exists) continue;
    var bal = Math.round(seed * (0.7 + Math.random() * 0.6)); // ±30%
    traderRegistry.push({ name: name, balance: bal });
    if (dualMarket && dualMarket.initialized && !dualMarket.traders[name]) dualMarket.addTrader(name, bal);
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
  var durationSec = (duration === '' || duration == null) ? 0 : Math.max(0, parseInt(duration, 10) || 0);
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

  // --- Optional market-creation config (applied ONLY when autoplay builds a
  //     fresh market; an active market is continued and ignores all of this).
  //     Anything on "random"/unchecked is resolved in _autoplayEnsureMarket. ---
  var BINS_FLOOR = 2, BINS_CEIL = 8192, LIQ_FLOOR = 1000, LIQ_CEIL = 1e15;

  var readRange = function (minOnId, minId, maxOnId, maxId, floor, ceil, label) {
    var out = { min: null, max: null };
    if (_autoplayChecked(minOnId)) {
      var lo = parseFloat(_autoplayField(minId, ''));
      if (isNaN(lo)) return { error: label + ': enter a Min value or untick Min' };
      out.min = Math.min(ceil, Math.max(floor, lo));
    }
    if (_autoplayChecked(maxOnId)) {
      var hi = parseFloat(_autoplayField(maxId, ''));
      if (isNaN(hi)) return { error: label + ': enter a Max value or untick Max' };
      out.max = Math.min(ceil, Math.max(floor, hi));
    }
    if (out.min != null && out.max != null && out.min > out.max) {
      return { error: label + ': Min must be ≤ Max' };
    }
    return out;
  };

  var binsRange = readRange('autoplayBinsMinOn', 'autoplayBinsMin', 'autoplayBinsMaxOn', 'autoplayBinsMax', BINS_FLOOR, BINS_CEIL, 'Bins range');
  var liqRange = readRange('autoplayLiqMinOn', 'autoplayLiqMin', 'autoplayLiqMaxOn', 'autoplayLiqMax', LIQ_FLOOR, LIQ_CEIL, 'Liquidity range');

  var kernelMode = _autoplayField('autoplayKernelMode', 'random');
  if (kernelMode !== 'percent' && kernelMode !== 'exact') kernelMode = 'random';
  var kVal = parseFloat(_autoplayField('autoplayKernelValue', ''));
  var kernelValue = isNaN(kVal) ? null : Math.max(0, kVal);

  var smkVariantSel = _autoplayField('autoplayMktSmkVariant', '');
  var bmmBeliefSel = _autoplayField('autoplayMktBmmBelief', '');

  var marketCfg = {
    smkVariant: smkVariantSel || null,
    bmmBelief: bmmBeliefSel || null,
    bins: binsRange, liq: liqRange,
    kernel: { mode: kernelMode, value: kernelValue },
  };
  var marketError = binsRange.error || liqRange.error ||
    ((kernelMode !== 'random' && kernelValue == null) ? 'Kernel width: enter a value or choose Random' : null);

  // --- Optional trade-target band + trader⇄LP separation. The band's basic
  //     validity always blocks start; the market-range fit/conflict is handled
  //     at start time (it depends on the live/created market). ---
  var tradeRangeOn = _autoplayChecked('autoplayTradeRangeOn');
  var tradeRangeMode = _autoplayField('autoplayTradeRangeMode', 'percent');
  if (tradeRangeMode !== 'exact') tradeRangeMode = 'percent';
  var trMin = parseFloat(_autoplayField('autoplayTradeRangeMin', ''));
  var trMax = parseFloat(_autoplayField('autoplayTradeRangeMax', ''));
  var tradeRange = { on: tradeRangeOn, mode: tradeRangeMode, min: null, max: null };
  var tradeRangeError = null;
  if (tradeRangeOn) {
    if (isNaN(trMin) || isNaN(trMax)) tradeRangeError = 'Trade target range: enter both Min and Max (or turn it off)';
    else if (trMin >= trMax) tradeRangeError = 'Trade target range: Min must be < Max';
    else if (tradeRangeMode === 'percent' && (trMin < 0 || trMax > 100)) tradeRangeError = 'Trade target range: percentages must be within 0–100';
    else { tradeRange.min = trMin; tradeRange.max = trMax; }
  }
  // Switch ON = a trader may also LP (default) → NOT separated.
  var separateLpTraders = !_autoplayChecked('autoplayTradersCanLp');

  // Optional behaviour-flow config.
  var behaviorMode = _autoplayChecked('autoplayBehaviorMode');
  var clamp01 = function (id, d) { var v = parseFloat(_autoplayField(id, d)); if (isNaN(v)) v = d; return Math.max(0, Math.min(1, v)); };
  var behaviorProbs = {
    buy:      clamp01('autoplayProbBuy', 0.5),
    sell:     clamp01('autoplayProbSell', 0.4),
    addLp:    clamp01('autoplayProbAddLp', 0.15),
    removeLp: clamp01('autoplayProbRemoveLp', 0.1),
  };
  var traderProbMode = _autoplayChecked('autoplayTraderProbMode');
  var traderProbs = [];
  var traderProbSum = 0;
  if (behaviorMode && traderProbMode) {
    var listEl = document.getElementById('autoplayTraderProbList');
    var inputs = listEl ? listEl.querySelectorAll('input[data-trader]') : [];
    for (var i = 0; i < inputs.length; i++) {
      var p = parseFloat(inputs[i].value);
      if (isNaN(p) || p < 0) p = 0;
      if (p > 0) { traderProbs.push({ name: inputs[i].getAttribute('data-trader'), p: p }); traderProbSum += p; }
    }
  }

  if (!interval || interval < 120) return { error: 'Interval must be at least 120 ms' };
  if (tradeRangeError) return { error: tradeRangeError };
  if (resolveMode !== 'random' && resolveMode !== 'concentrated') resolveMode = 'concentrated';
  if (tradersMode !== 'existing' && tradersMode !== 'define') tradersMode = 'existing';

  if (behaviorMode) {
    var anyProb = behaviorProbs.buy > 0 || behaviorProbs.sell > 0 || behaviorProbs.addLp > 0 || behaviorProbs.removeLp > 0;
    if (!anyProb && !allow.resolve) return { error: 'Set at least one action probability > 0 (or enable Resolving)' };
    if (traderProbMode && traderProbSum > 1 + 1e-9) {
      return { error: 'Trader probabilities sum to ' + traderProbSum.toFixed(2) + ' — must be ≤ 1' };
    }
  } else if (!allow.buy && !allow.sell && !allow.addLp && !allow.removeLp && !allow.topUp && !allow.resolve) {
    return { error: 'Enable at least one autoplay action' };
  }

  return {
    interval: interval, durationSec: durationSec, resolveMode: resolveMode,
    tradersMode: tradersMode, traderCount: traderCount, traderSeed: traderSeed, allow: allow,
    market: marketCfg, marketError: marketError,
    tradeRange: tradeRange, separateLpTraders: separateLpTraders,
    behaviorMode: behaviorMode, behaviorProbs: behaviorProbs,
    traderProbMode: traderProbMode, traderProbs: traderProbs,
    traderProbRemainder: Math.max(0, 1 - traderProbSum),
  };
}
function _autoplayField(id, def) { var el = document.getElementById(id); return el ? el.value : def; }
function _autoplayChecked(id) { var el = document.getElementById(id); return el ? !!el.checked : false; }

// ============================================================
// SUMMARY MODAL
// ============================================================
function _autoplayShowSummary(reason) {
  var modal = document.getElementById('autoplaySummaryModal');
  if (!modal) return;

  var elapsedSec = Math.round((Date.now() - autoplayState.startedAt) / 100) / 10;

  var titleEl = document.getElementById('autoplaySummaryTitle');
  var subEl = document.getElementById('autoplaySummarySub');
  if (titleEl) {
    var titles = {
      'user': 'Autoplay stopped by user',
      'stop': 'Autoplay stopped',
      'duration': 'Autoplay duration reached',
      'duration-resolve': 'Autoplay finished — market resolved at duration',
      'duration-noop': 'Autoplay duration reached (no resolve)',
      'resolve': 'Autoplay finished — market resolved',
      'resolve-error': 'Autoplay stopped — resolve failed',
    };
    titleEl.textContent = titles[reason] || 'Autoplay finished';
  }
  if (subEl) {
    subEl.textContent = _autoplayFmt(autoplayState.actionsCount) + ' actions in ' + elapsedSec + 's · ' +
      (autoplayState.errors.length ? autoplayState.errors.length + ' unexpected error(s)' : 'no unexpected errors');
  }

  var stats = document.getElementById('autoplaySummaryStats');
  if (stats) {
    var by = autoplayState.byType;
    stats.innerHTML =
      _autoplayStatCard('Buy', by.buy) + _autoplayStatCard('Sell', by.sell) +
      _autoplayStatCard('Add LP', by.addLp) + _autoplayStatCard('Remove LP', by.removeLp) +
      _autoplayStatCard('Top up', by.topUp) + _autoplayStatCard('Resolve', by.resolve) +
      _autoplayStatCard('Skipped', by.skip);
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
        html += '<div class="autoplay-summary-err">' +
          '<span class="autoplay-summary-err-time">' + _autoplayTsAt(e.t) + '</span>' +
          '<span class="autoplay-summary-err-body"><b>' + _autoplayEscape(e.action) + '</b> — ' +
          _autoplayEscape(e.message) + '</span></div>';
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
    '<div class="autoplay-summary-stat-label">' + label + '</div></div>';
}
function _autoplayTsAt(ms) {
  var s = Math.floor(ms / 1000), mm = Math.floor(s / 60), ss = s % 60, ms3 = ms % 1000;
  return (mm > 0 ? (mm + 'm' + (ss < 10 ? '0' : '') + ss + 's') : (ss + 's')) +
    '.' + (ms3 < 100 ? (ms3 < 10 ? '00' + ms3 : '0' + ms3) : ms3);
}
function _autoplayEscape(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}
function _autoplayFmt(n) {
  if (typeof formatCompact === 'function') return formatCompact(n);
  return String(n);
}

// Small programmatic surface (used by tests / external triggers).
window.Autoplay = {
  start: startAutoplay,
  stop: function () { stopAutoplay('user'); },
  resolveNow: autoplayResolveNow,
  closeReport: closeAutoplaySummary,
  isRunning: function () { return autoplayState.running; },
};
