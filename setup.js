// ============================================================
// DekantPM Comparison — Setup tab: market creation, custom bins, modals, input sync
// ============================================================
// PHASE 2: SETUP TAB
// ============================================================
var marketCreated = false;

// --- Trader Registry (persisted in localStorage, independent of market) ---
var traderRegistry = [];

function saveTraderRegistry() {
  try {
    localStorage.setItem('dekantpm_trader_registry_v1', JSON.stringify(traderRegistry));
  } catch (e) { /* ignore */ }
}

function loadTraderRegistry() {
  try {
    var raw = localStorage.getItem('dekantpm_trader_registry_v1');
    if (raw) traderRegistry = JSON.parse(raw);
  } catch (e) { /* ignore */ }
}

function registerTradersWithMarket() {
  if (!dualMarket || !dualMarket.initialized) return;
  for (var i = 0; i < traderRegistry.length; i++) {
    dualMarket.addTrader(traderRegistry[i].name, traderRegistry[i].balance);
  }
}

// ============================================================
// CONFIRM MODAL
// ============================================================
function showConfirmModal(title, text, onYes) {
  document.getElementById('confirmTitle').textContent = title;
  document.getElementById('confirmText').textContent = text;
  var yesBtn = document.getElementById('confirmYes');
  yesBtn.onclick = function () { closeConfirmModal(); onYes(); };
  document.getElementById('confirmModal').classList.add('open');
}

function closeConfirmModal() {
  document.getElementById('confirmModal').classList.remove('open');
}

document.getElementById('confirmModal').addEventListener('click', function (e) {
  if (e.target === this) closeConfirmModal();
});

// ============================================================
// CUSTOM BINS
// ============================================================
function onBinsChange(sel) {
  var customInput = document.getElementById('setupBinsCustom');
  if (sel.value === 'custom') {
    customInput.classList.add('visible');
    customInput.focus();
  } else {
    customInput.classList.remove('visible');
  }
}

function getSelectedBins() {
  var sel = document.getElementById('setupBins');
  if (sel.value === 'custom') {
    var v = parseInt(document.getElementById('setupBinsCustom').value, 10);
    return isNaN(v) ? null : v;
  }
  return parseInt(sel.value, 10);
}

// Show the LS-LMSR sensitivity input only when the LS-LMSR variant is selected.
function onSmkVariantChange(sel) {
  var grp = document.getElementById('setupLsSensitivityGroup');
  if (grp) grp.style.display = (sel.value === 'lslmsr') ? '' : 'none';
}

// ============================================================
// BMM PARAM SUGGESTION ("Suggest values for the other engine")
// ============================================================
// One-click best-effort tuner: looks at the current smooth-kernel variant,
// outcome range, bin count N, kernel width W, and pool liquidity and writes
// BMM defaults that put the BMM market in the strongest competitive position
// against the picked SMK leg.
//
// Heuristics (kept readable so the user can audit them in the toast):
//   • μ₀  = (rangeMin + rangeMax) / 2                        — neutral prior
//   • σ₀  ≈ range / k where k depends on W (narrow when W=0,
//            wider when the SMK kernel is broad)
//   • s₀  matches the SMK variant's effective overround:
//            L2     → 0.010   (baseline 1% half-spread)
//            LMSR   → 0.012   (LMSR has natural depth, BMM widens a hair)
//            LS-LMSR→ 0.008   (LS overround already taxes trades, BMM tightens)
//   • γ   inventory penalty scaled inversely with pool — bigger vault
//         absorbs more inventory before BMM widens
//   • λ   adverse-selection: 0.5 (default) is fine for L2; raise to 0.6 for
//         LMSR (deep books reward informed flow); drop to 0.4 for LS
//         (vault grows with TVL, sharing the risk)
//   • η   volatility coupling: 0.05 default; raise to 0.07 when W is large
//         (the SMK kernel smooths payouts, BMM needs a wider belief band)
//   • qMax  ≈ liquidity / 200 (clamped to [50, 5000]) — scales saturation
//         so trades around 0.5 % of TVL hit intensity ≈ 1
//   • For Gen·basis: K initial modes = clamp(N/16, 2, 4); maxComponents=12
//         (matches continues-bmm gen_basis preset)
//
// Belief shape (Gen·exact only):
//   • W=0  → keep Gaussian [1, 0, 0]  (sharp WTA → tight belief)
//   • W>0  → slight flat-top [1, 0, −0.05]  (matches SMK kernel smoothing)
function suggestBmmParams(btn) {
  var rangeMin = parseFloat(document.getElementById('setupRangeMin').value);
  var rangeMax = parseFloat(document.getElementById('setupRangeMax').value);
  if (!isFinite(rangeMin) || !isFinite(rangeMax) || rangeMax <= rangeMin) {
    return showToast('Set a valid outcome range first', 'error');
  }
  var span = rangeMax - rangeMin;
  var liq = parseFloat(document.getElementById('setupLiquidity').value);
  if (!isFinite(liq) || liq <= 0) liq = 100000;
  var W = parseFloat(document.getElementById('setupKernelWidth').value);
  if (!isFinite(W) || W < 0) W = 0;
  var N = (typeof getSelectedBins === 'function') ? getSelectedBins() : 32;
  if (!isFinite(N) || N < 2) N = 32;
  var variant = document.getElementById('setupSmkVariant').value || 'l2';
  var beliefKind = document.getElementById('setupBmmBeliefKind').value || 'gen_exact';

  // --- derive the suggestion ------------------------------------------------
  var mu0 = (rangeMin + rangeMax) / 2;

  // σ₀: narrow when W=0 (sharp WTA), wider when SMK kernel smooths.
  var sigmaDivisor = (W === 0) ? 8 : (W <= 2 ? 6 : 5);
  var sigma0 = span / sigmaDivisor;

  // Variant-specific spread/adverse tuning.
  var s0 = (variant === 'lslmsr') ? 0.008 : (variant === 'lmsr' ? 0.012 : 0.010);
  var lambda = (variant === 'lslmsr') ? 0.4 : (variant === 'lmsr' ? 0.6 : 0.5);
  // γ inversely scaled with pool depth; clamp so tiny pools don't explode it.
  var gammaRaw = 50 / Math.max(liq, 1);
  var gamma = Math.max(0.0001, Math.min(0.002, gammaRaw));
  var eta = W > 0 ? 0.07 : 0.05;

  // Saturation threshold scaled with pool; clamped to a sane band.
  var qMax = Math.max(50, Math.min(5000, Math.round(liq / 200)));

  // Reserve confidence: LS-LMSR's growing vault → a hair more cautious.
  var reserveAlpha = (variant === 'lslmsr') ? 0.995 : 0.99;

  // Gen·exact shape: keep λ₃=0 (no skew prior); λ₄ slight flat-top when the
  // settlement kernel is wide (matches SMK's payoff smoothing).
  var l2 = 1, l3 = 0;
  var l4 = (W >= 3) ? -0.05 : 0;

  // Gen·basis (mixture) tuning: pick K initial modes based on N and clamp.
  var K = Math.max(2, Math.min(4, Math.round(N / 16)));

  // --- write to the form ----------------------------------------------------
  function setInput(id, value) {
    var el = document.getElementById(id);
    if (el) el.value = String(value);
  }
  setInput('setupBmmMu0', mu0.toFixed(2));
  setInput('setupBmmSigma0', sigma0.toFixed(2));
  setInput('setupBmmS0', s0);
  setInput('setupBmmGamma', gamma.toPrecision(2));
  setInput('setupBmmLambda', lambda);
  setInput('setupBmmEta', eta);
  setInput('setupBmmQMax', qMax);
  setInput('setupBmmReserveAlpha', reserveAlpha);
  if (beliefKind === 'gen_exact') {
    setInput('setupBmmL2', l2);
    setInput('setupBmmL3', l3);
    setInput('setupBmmL4', l4);
  } else {
    setInput('setupBmmK', K);
    setInput('setupBmmMaxK', 12);
    setInput('setupBmmTauSpawn', 3);
    setInput('setupBmmAllowSpawn', 'true');
    setInput('setupBmmPiMin', 0.02);
    setInput('setupBmmTauMerge', 0.5);
  }

  // --- nudge the button so the user sees it fired --------------------------
  if (btn && btn.classList) {
    btn.classList.add('is-applied');
    setTimeout(function () { btn.classList.remove('is-applied'); }, 700);
  }

  // --- explain what changed -------------------------------------------------
  var smkLabel = variant === 'lslmsr' ? 'LS-LMSR' : (variant === 'lmsr' ? 'LMSR' : 'L2-norm');
  var beliefLabel = beliefKind === 'mixture' ? 'Gen·basis' : 'Gen·exact';
  showToast(
    'Suggested BMM params vs ' + smkLabel + ' (' + beliefLabel + '): ' +
    'μ₀=' + mu0.toFixed(1) + ', σ₀=' + sigma0.toFixed(1) +
    ', s₀=' + s0 + ', γ=' + gamma.toPrecision(2) +
    ', λ=' + lambda + ', η=' + eta + ', q_Max=' + qMax,
    'info'
  );
}

// Toggle Gen·exact-only vs Gen·basis-only parameter groups + repaint the
// explainer card so the parameter descriptions match the selected belief model.
function onBmmBeliefKindChange(sel) {
  var kind = (sel && sel.value) || 'gen_exact';
  var ge = document.querySelectorAll('.js-bmm-genexact-only');
  var mx = document.querySelectorAll('.js-bmm-mixture-only');
  for (var i = 0; i < ge.length; i++) ge[i].style.display = (kind === 'gen_exact') ? '' : 'none';
  for (var j = 0; j < mx.length; j++) mx[j].style.display = (kind === 'mixture') ? '' : 'none';
  if (typeof renderBmmExplainer === 'function') renderBmmExplainer(kind);
}

// Relabel the left ("Smooth-Kernel") engine across the UI when a specific variant
// is active — "L2-norm" / "LMSR" / "LS-LMSR". Caches the original label in
// data-base so re-running stays correct.
function updateEngineLabels() {
  var variant = (dualMarket && dualMarket.initConfig && dualMarket.initConfig.fees)
    ? dualMarket.initConfig.fees.smkVariant : 'l2';
  var name = variant === 'lslmsr' ? 'LS-LMSR'
    : variant === 'lmsr' ? 'LMSR'
    : 'L2-norm';
  var els = document.querySelectorAll('.js-smk-name');
  for (var i = 0; i < els.length; i++) {
    var base = els[i].getAttribute('data-base');
    if (base === null) {
      base = els[i].textContent;
      els[i].setAttribute('data-base', base);
    }
    // Show "Smooth-Kernel AMM (variant)" so the active variant is visible.
    els[i].textContent = base.replace(/AMM.*$/, 'AMM (' + name + '):');
  }
}

// ============================================================
// MARKET CREATION
// ============================================================
function confirmCreateMarket() {
  if (marketCreated) {
    showConfirmModal(
      'Replace Market?',
      'Creating a new market will discard all current market data, trades, and LP positions. Continue?',
      createMarket
    );
  } else {
    createMarket();
  }
}

function createMarket() {
  var N = getSelectedBins();
  var rangeMin = parseFloat(document.getElementById('setupRangeMin').value);
  var rangeMax = parseFloat(document.getElementById('setupRangeMax').value);
  var liquidity = parseFloat(document.getElementById('setupLiquidity').value);
  var kernelWidth = parseInt(document.getElementById('setupKernelWidth').value, 10);
  var tradeFeeBps = parseInt(document.getElementById('setupTradeFeeBps').value, 10) || 0;
  var lpFeeSharePct = parseInt(document.getElementById('setupLpFeeSharePct').value, 10) || 0;
  var redemptionFeeBps = parseInt(document.getElementById('setupRedemptionFeeBps').value, 10) || 0;
  var smkVariant = document.getElementById('setupSmkVariant').value;
  if (smkVariant !== 'l2' && smkVariant !== 'lmsr' && smkVariant !== 'lslmsr') smkVariant = 'l2';
  var lsSensitivity = (parseFloat(document.getElementById('setupLsSensitivity').value) || 30) / 100;

  // BMM parameters
  var bmmBeliefKindEl = document.getElementById('setupBmmBeliefKind');
  var bmmBeliefKind = bmmBeliefKindEl ? bmmBeliefKindEl.value : 'gen_exact';
  if (bmmBeliefKind !== 'mixture') bmmBeliefKind = 'gen_exact';
  var bmmMu0 = parseFloat(document.getElementById('setupBmmMu0').value);
  var bmmSigma0 = parseFloat(document.getElementById('setupBmmSigma0').value);
  var bmmL2 = parseFloat(document.getElementById('setupBmmL2').value);
  var bmmL3 = parseFloat(document.getElementById('setupBmmL3').value);
  var bmmL4 = parseFloat(document.getElementById('setupBmmL4').value);
  var bmmCfgOverrides = {
    s0: parseFloat(document.getElementById('setupBmmS0').value),
    gamma: parseFloat(document.getElementById('setupBmmGamma').value),
    lambda: parseFloat(document.getElementById('setupBmmLambda').value),
    eta: parseFloat(document.getElementById('setupBmmEta').value),
    qMax: parseFloat(document.getElementById('setupBmmQMax').value),
    reserveAlpha: parseFloat(document.getElementById('setupBmmReserveAlpha').value),
  };

  // Mixture (Gen·basis) specific: build initial components + ops config when chosen.
  var bmmComponents = null;
  var bmmMixtureOps = null;
  if (bmmBeliefKind === 'mixture') {
    var K = Math.max(1, Math.min(6, parseInt(document.getElementById('setupBmmK').value, 10) || 2));
    // Symmetric bumps: K=1 → one bump at μ₀; K≥2 → bumps spread uniformly across
    // [μ₀−σ₀, μ₀+σ₀] (matches the engine's default for K=2 when K=2).
    bmmComponents = [];
    var compVar = (bmmSigma0 / Math.SQRT2);
    compVar = compVar * compVar;
    if (K === 1) {
      bmmComponents.push({ pi: 1, mu: bmmMu0, sigma2: bmmSigma0 * bmmSigma0 });
    } else {
      for (var kc = 0; kc < K; kc++) {
        var t = K === 1 ? 0 : (kc - (K - 1) / 2) / Math.max(1, (K - 1) / 2);
        bmmComponents.push({ pi: 1 / K, mu: bmmMu0 + t * bmmSigma0, sigma2: compVar });
      }
    }
    bmmMixtureOps = {
      piMin: parseFloat(document.getElementById('setupBmmPiMin').value),
      tauMerge: parseFloat(document.getElementById('setupBmmTauMerge').value),
      maxComponents: parseInt(document.getElementById('setupBmmMaxK').value, 10),
      allowSpawn: document.getElementById('setupBmmAllowSpawn').value === 'true',
      tauSpawn: parseFloat(document.getElementById('setupBmmTauSpawn').value),
    };
  }

  if (!N || isNaN(N) || N < 2) return showToast('Bins must be >= 2', 'error');
  if (N > 1024) showToast('Warning: ' + N + ' bins may be slow for some operations', 'info');
  if (isNaN(rangeMin) || isNaN(rangeMax) || rangeMin >= rangeMax) return showToast('Range min must be < max', 'error');
  if (isNaN(liquidity) || liquidity <= 0) return showToast('Liquidity must be > 0', 'error');
  if (isNaN(kernelWidth) || kernelWidth < 0) return showToast('Kernel width must be >= 0', 'error');
  if (kernelWidth >= N) showToast('Warning: kernel width >= bins (extreme smoothing)', 'info');
  if (kernelWidth === 0) showToast('Note: W=0 makes settlement winner-takes-all (only the winning bin pays)', 'info');
  if (smkVariant === 'lslmsr' && (isNaN(lsSensitivity) || lsSensitivity <= 0)) return showToast('LS-LMSR sensitivity must be > 0', 'error');
  if (isNaN(bmmMu0)) return showToast('BMM μ₀ must be a number', 'error');
  if (!(bmmSigma0 > 0)) return showToast('BMM σ₀ must be > 0', 'error');
  if (bmmMu0 - 3 * bmmSigma0 < rangeMin || bmmMu0 + 3 * bmmSigma0 > rangeMax) {
    showToast('Note: BMM belief mass extends past the display range', 'info');
  }

  dualMarket = new DualMarket();
  dualMarket.init(N, rangeMin, rangeMax, liquidity, {
    tradeFeeBps: tradeFeeBps,
    lpFeeSharePct: lpFeeSharePct,
    redemptionFeeBps: redemptionFeeBps,
    smkVariant: smkVariant,
    lsSensitivity: lsSensitivity,
    bmmBeliefKind: bmmBeliefKind,
    bmmMu0: bmmMu0, bmmSigma0: bmmSigma0,
    bmmLambdas: [bmmL2, bmmL3, bmmL4],
    bmmComponents: bmmComponents,
    bmmCfgOverrides: bmmCfgOverrides,
    bmmMixtureOps: bmmMixtureOps,
  }, kernelWidth);
  var smkName = smkVariant === 'lslmsr' ? 'LS-LMSR'
    : smkVariant === 'lmsr' ? 'LMSR'
    : 'L2-norm';
  showToast('Left engine: ' + smkName + (smkVariant === 'lslmsr' ? ' (sensitivity ' + Math.round(lsSensitivity * 100) + '%)' : ''), 'info');
  updateEngineLabels();

  // Re-register all traders from persistent registry (with fresh wallets)
  registerTradersWithMarket();

  marketCreated = true;

  document.getElementById('distMuSlider').min = rangeMin;
  document.getElementById('distMuSlider').max = rangeMax;
  document.getElementById('distMuSlider').value = (rangeMin + rangeMax) / 2;
  document.getElementById('distMuInput').min = rangeMin;
  document.getElementById('distMuInput').max = rangeMax;
  document.getElementById('distMuInput').value = (rangeMin + rangeMax) / 2;
  updateDistLabels();

  document.getElementById('resolveSlider').min = rangeMin;
  document.getElementById('resolveSlider').max = rangeMax;
  document.getElementById('resolveSlider').value = (rangeMin + rangeMax) / 2;
  document.getElementById('resolveInput').min = rangeMin;
  document.getElementById('resolveInput').max = rangeMax;
  document.getElementById('resolveInput').value = (rangeMin + rangeMax) / 2;
  document.getElementById('resolveKernelWidthDisplay').textContent = kernelWidth;

  lastResolveValue = null;
  document.getElementById('resolveBtn').textContent = 'Resolve';
  document.getElementById('resolvePrevValue').textContent = '\u2014';
  document.getElementById('resolveSummaryCard').style.display = 'none';
  document.getElementById('payoutTableWrapper').style.display = 'none';
  document.getElementById('combinedPayoutWrapper').style.display = 'none';
  document.getElementById('kernelVizCard').style.display = 'none';
  document.getElementById('payoutAnalysisCard').style.display = 'none';
  document.getElementById('storyGenerateCard').style.display = 'none';
  document.getElementById('storyCard').style.display = 'none';
  resetStoryState();

  var ps = document.getElementById('distPreviewStats');
  var pc = document.getElementById('distPreviewCombined');
  if (ps) ps.style.display = 'none';
  if (pc) pc.style.display = 'none';

  enableTradingTabs();

  initDistCharts();
  initCombinedDistChart();
  // Draw the preview curve for the default mu/sigma/amount so the initial chart
  // matches the inputs (otherwise the preview stays empty until a manual nudge).
  updateDistPreview();

  renderTraderList();
  updateTraderSelectors();

  lpChartsInitialized = false;
  updateSaveLoadBtn();
  initSliderFills();
  showToast('Market created: ' + N + ' bins, range [' + rangeMin + ', ' + rangeMax + '], k=' + formatCompact(liquidity), 'info');
}

function addTrader() {
  var nameEl = document.getElementById('traderName');
  var balanceEl = document.getElementById('traderBalance');
  var name = nameEl.value.trim();
  var balance = parseFloat(balanceEl.value);

  if (!name) return showToast('Trader name is required', 'error');
  if (isNaN(balance) || balance <= 0) return showToast('Balance must be > 0', 'error');

  for (var i = 0; i < traderRegistry.length; i++) {
    if (traderRegistry[i].name === name) return showToast('Trader already exists: ' + name, 'error');
  }

  traderRegistry.push({ name: name, balance: balance });
  saveTraderRegistry();

  if (dualMarket && dualMarket.initialized) {
    dualMarket.addTrader(name, balance);
  }

  nameEl.value = '';
  renderTraderList();
  updateTraderSelectors();
  showToast('Added trader: ' + name + ' ($' + formatCompact(balance) + ')', 'info');
}

function removeTrader(name) {
  traderRegistry = traderRegistry.filter(function (t) { return t.name !== name; });
  saveTraderRegistry();
  renderTraderList();
  updateTraderSelectors();
  showToast('Removed trader: ' + name, 'info');
}

function resetTraders() {
  if (traderRegistry.length === 0) return showToast('No traders to reset', 'info');
  showConfirmModal('Reset Traders', 'This will clear all traders from the list. Continue?', function () {
    traderRegistry = [];
    saveTraderRegistry();
    renderTraderList();
    updateTraderSelectors();
    showToast('Trader list cleared', 'info');
  });
}

function topUpTrader(name) {
  if (!dualMarket || !dualMarket.initialized) return showToast('Create a market first to top up traders', 'error');
  showInputModal('Top Up Trader', 'Enter amount for ' + name + ':', '', function (val) {
    var amount = parseFloat(val);
    if (isNaN(amount) || amount <= 0) return showToast('Invalid amount', 'error');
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
    saveTraderRegistry();
    renderTraderList();
    refreshDistCharts();
    showToast('Topped up ' + name + ' by $' + formatCompact(amount), 'info');
  });
}

function renderTraderList() {
  var container = document.getElementById('traderList');
  if (traderRegistry.length === 0) {
    container.innerHTML = '<div class="empty-state" style="padding:20px;"><div class="empty-state-text">No traders yet</div></div>';
    return;
  }
  var html = '';
  for (var i = 0; i < traderRegistry.length; i++) {
    var reg = traderRegistry[i];
    var n = reg.name;
    var walletInfo = '';
    if (dualMarket && dualMarket.initialized && dualMarket.traders[n]) {
      var t = dualMarket.traders[n];
      walletInfo = 'SMK: $' + formatCompact(t.smkWallet) + ' | BMM: $' + formatCompact(t.bmmWallet);
    } else {
      walletInfo = 'Balance: $' + formatCompact(reg.balance);
    }
    html += '<div class="trader-row">' +
      '<span class="trader-name">' + n + '</span>' +
      '<span class="trader-wallet">' + walletInfo + '</span>' +
      '<button class="btn btn-sm btn-outline" onclick="topUpTrader(\'' + n.replace(/'/g, "\\'") + '\')">Top Up</button>' +
      '<button class="btn btn-sm btn-outline" onclick="removeTrader(\'' + n.replace(/'/g, "\\'") + '\')" title="Remove" style="color:var(--danger);padding:4px 8px;">&times;</button>' +
      '</div>';
  }
  container.innerHTML = html;
}

function updateTraderSelectors() {
  var names = traderRegistry.map(function (t) { return t.name; });
  var lpNames = ['Creator'].concat(names);

  var distSel = document.getElementById('distTraderSelect');
  if (distSel) {
    var prevDist = distSel.value;
    distSel.innerHTML = '';
    for (var i = 0; i < names.length; i++) {
      var opt = document.createElement('option');
      opt.value = names[i];
      opt.textContent = names[i];
      distSel.appendChild(opt);
    }
    if (prevDist && names.indexOf(prevDist) >= 0) distSel.value = prevDist;
  }

  var sellSel = document.getElementById('sellTraderSelect');
  if (sellSel) {
    var prevSell = sellSel.value;
    sellSel.innerHTML = '';
    for (var s = 0; s < names.length; s++) {
      var sopt = document.createElement('option');
      sopt.value = names[s];
      sopt.textContent = names[s];
      sellSel.appendChild(sopt);
    }
    if (prevSell && names.indexOf(prevSell) >= 0) sellSel.value = prevSell;
    if (typeof refreshSellCharts === 'function' && dualMarket && dualMarket.initialized) {
      refreshSellCharts();
    }
  }

  var lpSel = document.getElementById('lpTraderSelect');
  if (lpSel) {
    var prevLp = lpSel.value;
    lpSel.innerHTML = '';
    // "All LPs" aggregate option
    var allOpt = document.createElement('option');
    allOpt.value = '__ALL__';
    allOpt.textContent = 'All LPs (aggregate)';
    lpSel.appendChild(allOpt);
    for (var j = 0; j < lpNames.length; j++) {
      var opt2 = document.createElement('option');
      opt2.value = lpNames[j];
      opt2.textContent = lpNames[j] + (lpNames[j] === 'Creator' ? ' (initial LP)' : '');
      lpSel.appendChild(opt2);
    }
    if (prevLp && (lpNames.indexOf(prevLp) >= 0 || prevLp === '__ALL__')) lpSel.value = prevLp;
  }
}

// ============================================================
// INPUT SYNC HELPERS
// ============================================================
function getDistSigma() {
  if (!dualMarket || !dualMarket.smk) return null;
  var range = dualMarket.smk.rangeMax - dualMarket.smk.rangeMin;
  var conf = parseInt(document.getElementById('distConfSlider').value, 10);
  var maxSigma = range / 2;
  var minSigma = range / (dualMarket.smk.N * 2);
  return maxSigma - (conf / 100) * (maxSigma - minSigma);
}

function updateDistLabels() {
  if (!dualMarket || !dualMarket.smk) return;
  var mu = parseFloat(document.getElementById('distMuSlider').value);
  var el = document.getElementById('distMuLabel');
  if (el) el.textContent = '(' + mu.toFixed(1) + ')';

  var sigma = getDistSigma();
  var conf = parseInt(document.getElementById('distConfSlider').value, 10);
  document.getElementById('distSigmaDisplay').textContent = '\u03C3 = ' + (sigma !== null ? sigma.toFixed(2) : '—');
  document.getElementById('distSigmaLabel').textContent = '(' + conf + '%)';
}

// Slider filled-track (Webkit/Blink — Firefox handled by ::-moz-range-progress CSS)
function updateSliderFill(el) {
  var min = parseFloat(el.min) || 0;
  var max = parseFloat(el.max) || 100;
  var val = parseFloat(el.value);
  if (isNaN(val)) val = min;
  var pct = max > min ? ((val - min) / (max - min)) * 100 : 0;
  el.style.background = 'linear-gradient(to right, var(--primary) 0%, var(--primary) ' + pct + '%, var(--border) ' + pct + '%, var(--border) 100%)';
}
function initSliderFills() {
  var sliders = document.querySelectorAll('input[type="range"]');
  for (var i = 0; i < sliders.length; i++) updateSliderFill(sliders[i]);
}
document.addEventListener('input', function (e) {
  if (e.target && e.target.type === 'range') updateSliderFill(e.target);
});

// Adaptive preview scheduling — rAF for moderate markets, debounce for very large
var _previewRAF = 0;
var _debouncedPreview60 = debounce(function () { updateDistPreview(); }, 60);
function schedulePreview() {
  if (!dualMarket || !dualMarket.smk) return;
  var N = dualMarket.smk.N;
  if (N < 128) { updateDistPreview(); return; }
  if (N >= 512) { _debouncedPreview60(); return; }
  if (_previewRAF) cancelAnimationFrame(_previewRAF);
  _previewRAF = requestAnimationFrame(function () { _previewRAF = 0; updateDistPreview(); });
}

// Mu slider <-> input sync
document.getElementById('distMuSlider').addEventListener('input', function () {
  document.getElementById('distMuInput').value = this.value;
  updateDistLabels();
  schedulePreview();
});
document.getElementById('distMuInput').addEventListener('input', function () {
  var min = parseFloat(document.getElementById('distMuSlider').min);
  var max = parseFloat(document.getElementById('distMuSlider').max);
  var v = parseFloat(this.value);
  if (!isNaN(v) && !isNaN(min) && !isNaN(max)) {
    v = Math.max(min, Math.min(max, v));
    this.value = v;
  }
  document.getElementById('distMuSlider').value = this.value;
  updateDistLabels();
  schedulePreview();
});

// Confidence slider updates sigma display + preview
document.getElementById('distConfSlider').addEventListener('input', function () {
  updateDistLabels();
  schedulePreview();
});

// Amount change updates preview
document.getElementById('distAmount').addEventListener('input', function () {
  schedulePreview();
});

// Resolve slider <-> input sync
document.getElementById('resolveSlider').addEventListener('input', function () {
  document.getElementById('resolveInput').value = this.value;
});
document.getElementById('resolveInput').addEventListener('input', function () {
  document.getElementById('resolveSlider').value = this.value;
});


// ============================================================
// BMM Parameter Explainer (Setup tab, below the form)
// ============================================================
// Renders a CATEGORISED, COLLAPSIBLE description card under the Setup form.
// Each parameter card is clickable and opens a modal with a longer detail
// section, a worked example, and (where applicable) the underlying formula.
//
// Tag categories:
//   • core     — defines what the belief family / pricing math IS
//   • market   — economic / behavioural knob (spread, learning, solvency)
//   • init     — set once at market creation; the starting state
//   • manage   — only for Gen·basis: how the mixture evolves component count
//
// Content depends on the chosen BMM belief model (Gen·exact vs Gen·basis).
// The card auto-rerenders on belief-kind change (see onBmmBeliefKindChange)
// and STAYS COLLAPSED across re-renders unless the user has explicitly opened it.

// Each param now carries: name, tag, desc (one-liner shown in the card),
// detail (longer explanation in modal), example (worked numeric example),
// formula (optional; rendered in modal as a monospace block).
function _bmmExplainerCommon() {
  return [
    {
      heading: 'Market Economics (spread & learning)',
      blurb: 'These tune <em>how the MM behaves</em> as a market participant — how aggressive the quote is, how fast it learns, how harsh it is on big trades. Tweak these to dial the market\'s personality without changing the belief math.',
      params: [
        {
          name: 's<sub>0</sub>', tag: 'market',
          desc: '<b>Base spread.</b> The MM\'s minimum half-spread, as a fraction of fair price. Always charged. Larger → wider quote, more LP edge, fewer trades.',
          detail: 'The lower bound on the MM\'s half-spread, charged on every trade regardless of size, inventory, or volatility. It is the "rent" the MM keeps as a flat margin on top of fair value. Together with the redemption fee it sets the round-trip cost floor a trader pays.',
          formula: 'base = s_0 \\cdot \\lvert\\text{fair}\\rvert',
          example: 'fair = 0.40, s₀ = 0.01 → base spread = 0.004. The MM quotes 0.404 (ask) / 0.396 (bid) before any other term. A round-trip costs at least 2&middot;0.004 = 0.008.',
        },
        {
          name: '&gamma;', tag: 'market',
          desc: '<b>Inventory adjustment.</b> Penalises the MM for holding a net short/long position: spread grows with |mmShort + q|. Pushes traders to mean-revert the book. Larger → MM unwinds faster, smaller positions tolerated.',
          detail: 'When the MM is short q units, buying more of the same contract costs the trader more (because the MM gets even more exposed). Conversely, selling that contract to the MM is cheaper (because the MM offloads risk). γ sets how aggressively this skew grows with inventory size.',
          formula: '\\text{inventory} = \\gamma \\cdot \\lvert \\text{mmShort} + q \\rvert \\cdot \\lvert \\text{fair} \\rvert',
          example: 'mmShort = 200, q = 50 (buy), fair = 0.40, γ = 0.0005 → inventory = 0.0005 · 250 · 0.40 = 0.05. The 51st unit costs the trader fair + 0.05 + (other terms) = a much wider quote than the 1st.',
        },
        {
          name: '&lambda; (adverse)', tag: 'market',
          desc: '<b>Adverse-selection charge.</b> Wider spread on larger / more informed trades, proportional to <code>intensity &middot; |&part;P/&part;&mu;| &middot; &sigma;</code>. Protects LPs from informed traders. Larger → big trades pay more.',
          detail: 'Big trades are statistically more likely to come from informed traders. λ adds a charge proportional to the per-σ price move (|∂P/∂μ|·σ) scaled by trade intensity. It is the LP\'s premium against being adversely selected. λ = 0 turns off the protection entirely.',
          formula: '\\text{adverse} = \\lambda \\cdot \\text{intensity} \\cdot \\Bigl\\lvert \\tfrac{\\partial P}{\\partial \\mu} \\Bigr\\rvert \\cdot \\sigma',
          example: 'intensity = 0.6, |∂P/∂μ| = 0.03, σ = 12, λ = 0.5 → adverse = 0.5 · 0.6 · 0.03 · 12 = 0.108. A 60%-of-qMax trade pays an extra 0.108 in price-units of spread.',
        },
        {
          name: '&eta;', tag: 'market',
          desc: '<b>Volatility adjustment.</b> Adds spread proportional to the belief\'s relative spread (&sigma;<sub>rel</sub> = &sigma;/max(|&mu;|,&sigma;)). Wider when the MM is uncertain.',
          detail: 'When the MM\'s belief is wide (high σ relative to where it lives), every quote is more speculative. η lets the MM widen quotes proportionally to its own uncertainty, narrowing them as the belief sharpens. The relative form prevents huge-μ markets (like BTC price) from being over-penalised.',
          formula: '\\text{volatility} = \\eta \\cdot \\frac{\\sigma}{\\max(\\lvert\\mu\\rvert,\\,\\sigma)} \\cdot \\lvert \\text{fair} \\rvert',
          example: 'μ = 50, σ = 15, fair = 0.40, η = 0.05 → σ_rel = 15/50 = 0.3, volatility term = 0.05 · 0.3 · 0.40 = 0.006. Drops to ~0.001 once trading sharpens σ to ~3.',
        },
        {
          name: 'q<sub>Max</sub>', tag: 'market',
          desc: '<b>Trade-size scale.</b> Normaliser used by the adverse-selection term: <code>intensity = min(1, |q|/q<sub>Max</sub>)</code>. Smaller → small trades look "big" → wider spreads sooner. A scale knob, not a hard cap.',
          detail: 'q_Max is not a maximum trade size — it is the size that maps to intensity = 1 (i.e., "as informed-looking as we model"). It also acts as the unit for the simplified-learning weight. Lower it for retail-scale markets, raise it for institutional flow.',
          formula: '\\text{intensity} = \\min\\!\\left(1,\\; \\frac{\\lvert q \\rvert}{q_{\\text{Max}}}\\right)',
          example: 'q_Max = 500. A 50-unit trade → intensity = 0.1 (whisper-quiet, narrow adverse term). A 5,000-unit trade → intensity clamps at 1 (full charge). Halving q_Max to 250 doubles the intensity on every trade below q_Max.',
        },
        {
          name: 'Reserve &alpha;', tag: 'market',
          desc: '<b>Solvency confidence.</b> The MM holds cash &ge; VaR<sub>&alpha;</sub> of post-trade liability. &alpha; = 0.99 → MM is solvent in 99% of belief-sampled outcomes. Higher → safer LPs, fewer withdrawals allowed.',
          detail: 'After each trade the MM Monte-Carlo-samples the belief, computes the total liability L(θ) at each draw, sorts them, and takes the α-quantile. mmCash must stay ≥ this reserve, otherwise LP withdrawals are blocked. α=0.99 → reserve covers the worst 1% tail; α=0.999 → the worst 0.1%, much safer but locks more cash.',
          formula: '\\text{reserve} = \\max\\bigl(0,\\; \\text{VaR}_{\\alpha}(L(\\theta))\\bigr) \\quad \\text{under the current belief}',
          example: 'α = 0.99 with 5000 MC samples → reserve = 50th-worst sampled liability. If reserve = 8,000 and mmCash = 10,000, LP can withdraw at most 10,000 − 8,000 = 2,000 before the gate fires.',
        },
      ],
    },
    {
      heading: 'Initial State (set once at genesis)',
      blurb: 'These define the belief the MM <em>starts with</em>, before any trades. They only describe the prior; once trading begins, Bayesian updates take over and these values stop mattering directly.',
      params: [
        {
          name: '&mu;<sub>0</sub>', tag: 'init',
          desc: '<b>Initial belief location.</b> Where the MM thinks &theta; is most likely at t=0. Sets the genesis center of the belief PDF.',
          detail: 'The MM\'s initial guess at the most likely outcome. Sets the centre of the prior PDF. Trades immediately start pulling μ around via Bayesian updates, so μ₀ only really matters for the first few quotes — but those quotes can lock in initial mispricing if μ₀ is far from consensus.',
          example: 'Range [0, 100], no strong prior → μ₀ = 50 (center). Strong prior toward upper outcomes (e.g., "BTC > 100K") → μ₀ = 75.',
        },
        {
          name: '&sigma;<sub>0</sub>', tag: 'init',
          desc: '<b>Initial belief spread.</b> How uncertain the MM is at t=0. Bigger &sigma;<sub>0</sub> → wider PDF, less confident first quotes, more room to learn from trades. Drives <code>&sigma;<sub>min</sub> = 0.1&middot;&sigma;<sub>0</sub></code> and <code>&sigma;<sub>&epsilon;</sub> = 1.0&middot;&sigma;<sub>0</sub></code> (the learning-noise scales).',
          detail: 'How wide the prior is. Also sets two derived scales: σ_min (variance floor, prevents over-confidence) and σ_ε (the assumed signal noise, controls how much a single trade can move the belief). High σ₀ = humble, slow-to-learn; low σ₀ = opinionated, easily-confirmed.',
          formula: '\\sigma_{\\min} = 0.1\\,\\sigma_0, \\qquad \\sigma_{\\varepsilon} = 1.0\\,\\sigma_0',
          example: 'Range width 100, no domain knowledge → σ₀ ≈ (range)/6 ≈ 17 (the 6-σ rule covers 99.7%). Tight prior with known consensus → σ₀ = 5.',
        },
      ],
    },
  ];
}

function _bmmExplainerGenExact() {
  return {
    title: 'Gen&middot;exact (max-entropy exp(&minus;poly))',
    intro: 'Belief PDF: <code>p(&theta;) = exp(&minus;E(u))/(&sigma;&middot;Z)</code> where <code>u = (&theta;&minus;&mu;)/&sigma;</code> and <code>E(u) = &frac12;&lambda;<sub>2</sub>u&sup2; + &lambda;<sub>3</sub>u&sup3; + &lambda;<sub>4</sub>u&#8308; + &lambda;<sub>6</sub>u&#8310;</code>. The shape is fixed at creation; only &mu; and &sigma; move under Bayesian updates (variance-domain conjugate step, precision-weighted). &lambda;<sub>6</sub> is an auto-stabiliser, derived from &lambda;<sub>3</sub>,&lambda;<sub>4</sub>, that keeps any choice integrable.',
    sections: [
      {
        heading: 'Core Model (defines the belief shape)',
        blurb: 'These pick out one shape from the max-entropy family. They are <em>not</em> economic knobs — they encode what the MM believes the world looks like before any trades. Frozen post-creation.',
        params: [
          {
            name: '&lambda;<sub>2</sub>', tag: 'core',
            desc: '<b>Quadratic weight.</b> &lambda;<sub>2</sub>=1 → near-Gaussian; &lambda;<sub>2</sub>&lt;0 → the &minus;&frac12;|&lambda;<sub>2</sub>|u&sup2; term flips into an outward-pushing potential and the PDF goes <b>bimodal</b> (two camps).',
            detail: 'Quadratic weight in the exponent. λ₂ > 0 is a confining bowl (pulls mass toward μ → unimodal). λ₂ < 0 flips the bowl into a hill (pushes mass away from μ → bimodal), the auto-stabiliser λ₆ prevents the tails from running away. λ₂ ≈ 1 with λ₃ = λ₄ = 0 reproduces a standard Gaussian shape.',
            formula: 'E(u) = \\tfrac{1}{2}\\,\\lambda_2\\,u^2 \\;+\\; \\lambda_3\\,u^3 \\;+\\; \\lambda_4\\,u^4 \\;+\\; \\lambda_6\\,u^6',
            example: 'λ₂ = 1, λ₃ = 0, λ₄ = 0 → plain Gaussian. λ₂ = −0.5 → PDF develops two peaks symmetric around μ, separated by ~1.4σ.',
          },
          {
            name: '&lambda;<sub>3</sub>', tag: 'core',
            desc: '<b>Cubic weight (skew).</b> Non-zero tilts the PDF: +&lambda;<sub>3</sub> → mass piled on the lower side, tail on the upper.',
            detail: 'Cubic term. Sign controls skew direction; magnitude controls strength. Useful for markets where the outcome distribution is one-sided (e.g., default risk, where tail goes only one way). Also bumps up λ₆ automatically so the heavier side stays integrable.',
            formula: '\\cdots + \\lambda_3\\,u^3 + \\cdots \\qquad\\text{auto-stab:}\\quad \\lambda_6 \\mathrel{+}= 0.03\\,\\lvert\\lambda_3\\rvert',
            example: 'λ₃ = +0.2 → short right tail, mass piled on the left of μ. λ₃ = −0.2 → the mirror image. Beyond |λ₃| ≈ 0.5 the shape gets aggressive enough that the stabiliser dominates the look.',
          },
          {
            name: '&lambda;<sub>4</sub>', tag: 'core',
            desc: '<b>Quartic weight (tails).</b> &lambda;<sub>4</sub>&gt;0 → thinner tails / flat-top (more confident in the bulk); &lambda;<sub>4</sub>&lt;0 → flat-top, plateau shape. Combine with &lambda;<sub>2</sub>&lt;0 for sharper bimodal modes.',
            detail: 'Quartic term, controls tail behavior. λ₄ > 0 → sub-Gaussian tails (the MM thinks extreme outcomes are very unlikely). λ₄ < 0 → the auto-stabiliser ramps λ₆ up by 0.06·|λ₄|, producing a plateau-shaped PDF (everything within a window is roughly equally likely, then sharp cutoff).',
            formula: '\\cdots + \\lambda_4\\,u^4 + \\cdots \\qquad\\text{auto-stab:}\\quad \\lambda_6 \\mathrel{+}= 0.06\\,\\max(0,\\,-\\lambda_4)',
            example: 'λ₄ = +0.3 → thinner tails than Gaussian, sharper peak. λ₄ = −0.5 → flat-topped, plateau shape. Combine λ₂ = −0.5 + λ₄ = −0.5 → two well-separated narrow modes.',
          },
        ],
      },
    ].concat(_bmmExplainerCommon()),
  };
}

function _bmmExplainerMixture() {
  return {
    title: 'Gen&middot;basis (Gaussian mixture)',
    intro: 'Belief PDF: <code>p(&theta;) = &Sigma;<sub>k</sub> &pi;<sub>k</sub>&middot;N(&theta;; &mu;<sub>k</sub>, &sigma;<sub>k</sub>&sup2;)</code>. Genuinely multi-modal — two disagreeing camps stay as two bumps rather than averaging into a mushy middle. Each Bayesian update does a responsibility step (log-sum-exp over components) + a per-component conjugate update; then prune/merge/cap keeps the component count bounded. Pricing for GAUSSIAN contracts is closed-form by linearity: <code>Price = &Sigma; &pi;<sub>k</sub> &middot; priceGaussianPayoff(c, w, &mu;<sub>k</sub>, &sigma;<sub>k</sub>&sup2;)</code>.',
    sections: [
      {
        heading: 'Core Model (defines the belief shape)',
        blurb: 'These pick out the initial shape of the mixture and how it is allowed to grow / shrink over time. Unlike Gen&middot;exact\'s fixed shape, the mixture\'s component count can change adaptively.',
        params: [
          {
            name: 'Initial modes K', tag: 'core',
            desc: '<b>How many bumps at genesis.</b> Auto-placed at <code>&mu;<sub>0</sub> &plusmn; &sigma;<sub>0</sub></code> with equal weights and width <code>&sigma;<sub>0</sub>/&radic;2</code>. K=1 → single-mode start; K=2 → "two camps" prior; K&ge;3 → richer multi-modal init.',
            detail: 'Decides the initial component count and their spacing. Higher K gives the mixture more expressive power right out of the gate but also costs more per-trade (pricing/update is O(K)). The components will merge or get pruned as trading reveals which modes were real, so over-provisioning K is safe.',
            formula: '\\text{component }k:\\quad \\pi_k = \\tfrac{1}{K}, \\quad \\mu_k = \\mu_0 + \\Delta_k, \\quad \\sigma_k^2 = \\bigl(\\tfrac{\\sigma_0}{\\sqrt{2}}\\bigr)^{\\!2}',
            example: 'K = 2 + μ₀ = 50, σ₀ = 15 → components at (μ=42.5, σ²=112.5) and (μ=57.5, σ²=112.5). K = 3 → three equally spaced bumps at 35, 50, 65.',
          },
        ],
      },
      {
        heading: 'Mixture Management (component-count dynamics)',
        blurb: 'After every Bayesian update we tidy the mixture so K stays bounded. These knobs control <em>how</em> tidiness happens — pruning, merging close pairs, and (optionally) spawning a new mode for a signal that no existing component can explain.',
        params: [
          {
            name: 'Allow mode spawn', tag: 'manage',
            desc: '<b>Adaptive K.</b> When ON, a confident signal far from <em>every</em> existing mode seeds a new component. Lets the mixture grow a third camp instead of dragging an existing one. Turn OFF for fixed-K behaviour.',
            detail: 'When a confident trade signal lands far from every existing mode, the natural Bayesian update would drag the closest mode across the gap — distorting both that mode and the rest. Spawning instead seeds a brand-new component at the signal with a small initial weight, and lets responsibility decide whether it survives the next few trades.',
            example: 'OFF: belief mass concentrates around existing modes only, no new "camps" form. ON: a series of buys at θ = 90 in a market whose modes sit at 30 and 50 spawns a third mode at ~90 (which then attracts subsequent learning).',
          },
          {
            name: '&tau;<sub>spawn</sub>', tag: 'manage',
            desc: '<b>Spawn threshold (&sigma; units).</b> A signal closer than &tau;<sub>spawn</sub>&middot;&sigma;<sub>k</sub> to any mode just updates it; farther seeds a new mode. Larger → harder to spawn, fewer modes.',
            detail: 'τ_spawn measures distance from the nearest mode in units of that mode\'s own σ. Below the threshold → ordinary update; above → spawn. Setting it too low → component explosion (every small surprise spawns a new mode). Too high → spawning never fires, mixture loses its adaptive edge.',
            formula: '\\text{spawn if}\\quad \\min_{k}\\, \\frac{\\lvert \\text{signal} - \\mu_k \\rvert}{\\sigma_k} \\;>\\; \\tau_{\\text{spawn}}',
            example: 'Modes at μ = 50, σ = 10. τ_spawn = 3 → a signal at θ = 75 has distance 2.5σ, below threshold → just updates. Same modes, signal at θ = 90 → distance 4σ → spawns new mode.',
          },
          {
            name: 'Max components', tag: 'manage',
            desc: '<b>Hard cap.</b> If pruning+merging haven\'t reduced K to this many, the closest remaining pair is force-merged (moment-preserving). Bounds memory and pricing cost regardless of flow.',
            detail: 'Insurance against runaway K. After prune and τ-based merge run, if K is still over this cap, the two closest components are force-merged repeatedly until at-cap. The moment-matched merge preserves the mixture\'s mean and variance exactly, so the high-level shape stays right even when a forced merge fires.',
            example: 'Cap = 6. Spawn brings K = 7 → the closest two components fuse to bring K back to 6. Set cap = 2 to force a strictly bimodal belief; set cap = 16 to give the mixture nearly free rein.',
          },
          {
            name: '&pi;<sub>min</sub>', tag: 'manage',
            desc: '<b>Prune threshold.</b> After each update, components with weight &lt; &pi;<sub>min</sub> are dropped and the rest renormalised. Removes irrelevant modes that the responsibility step starved.',
            detail: 'Components whose weight π drops below this floor get deleted (and remaining π\'s renormalised so they still sum to 1). Cleans up modes that the responsibility step starved (because the signals consistently routed elsewhere). At least one component is always kept, even if all are below π_min.',
            example: 'π_min = 0.02 → any component holding <2% of the belief weight gets pruned. After three trades all routing to one mode, the other might fall to π = 0.01 and disappear.',
          },
          {
            name: '&tau;<sub>merge</sub>', tag: 'manage',
            desc: '<b>Merge tightness.</b> Two components fuse (moment-matched) when <code>|&Delta;&mu;| &lt; &tau;&middot;(&sigma;<sub>i</sub>+&sigma;<sub>j</sub>)</code>. Smaller &tau; → keeps near-duplicates distinct longer; larger → aggressively unifies modes.',
            detail: 'Two components are considered near-duplicates (and merged) when their means are closer than τ times the sum of their stddevs. Lower τ → modes stay separate longer (more bimodality preserved). Higher τ → close pairs aggressively unify (faster cleanup, less expressive belief).',
            formula: '\\text{merge if}\\quad \\lvert \\mu_i - \\mu_j \\rvert \\;<\\; \\tau_{\\text{merge}} \\cdot (\\sigma_i + \\sigma_j)',
            example: 'Two components: μ=49 σ=4, μ=51 σ=4. Distance = 2; τ(σ_i+σ_j) = 0.5·8 = 4. Since 2 < 4 → merge into a single component at (μ ≈ 50, σ² covering both).',
          },
        ],
      },
    ].concat(_bmmExplainerCommon()),
  };
}

var _BMM_TAG_LABELS = {
  core:   { label: 'core model',    cls: 'bmm-tag-core' },
  market: { label: 'market',        cls: 'bmm-tag-market' },
  init:   { label: 'initial state', cls: 'bmm-tag-init' },
  manage: { label: 'mixture mgmt',  cls: 'bmm-tag-manage' },
};

// Latest spec lookup so the modal can find the clicked param without
// re-running the whole renderer. Keyed by section index + param index.
var _BMM_EXPLAINER_LATEST = null;

// Whether the user has opened the panel since the last belief-kind change.
// Defaults to false → collapsed by default and on every fresh render.
var _BMM_EXPLAINER_OPEN = false;

// Escape a string for safe use inside an HTML attribute (data-tex).
function _escAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Walk a root element and render every [data-tex] node with KaTeX. Falls
// back to a plain monospace pre-format if KaTeX isn't loaded yet.
function _renderTexElements(root) {
  if (!root) return;
  var nodes = root.querySelectorAll ? root.querySelectorAll('[data-tex]') : [];
  for (var i = 0; i < nodes.length; i++) {
    var el = nodes[i];
    var tex = el.getAttribute('data-tex');
    if (!tex) continue;
    if (typeof katex !== 'undefined' && katex.render) {
      try {
        katex.render(tex, el, {
          throwOnError: false, displayMode: true, output: 'html',
          strict: 'ignore',
        });
      } catch (e) { el.textContent = tex; }
    } else {
      // KaTeX not ready yet; raw LaTeX as a graceful fallback.
      el.textContent = tex;
    }
  }
}

function toggleBmmExplainer() {
  _BMM_EXPLAINER_OPEN = !_BMM_EXPLAINER_OPEN;
  var card = document.getElementById('bmmExplainerCard');
  if (!card) return;
  card.classList.toggle('is-collapsed', !_BMM_EXPLAINER_OPEN);
  var arrow = card.querySelector('.bmm-explainer-toggle .arrow');
  if (arrow) arrow.textContent = _BMM_EXPLAINER_OPEN ? '▼' : '▶';
  var label = card.querySelector('.bmm-explainer-toggle .label');
  if (label) label.textContent = _BMM_EXPLAINER_OPEN ? 'Hide' : 'Show';
}

function renderBmmExplainer(kind) {
  var card = document.getElementById('bmmExplainerCard');
  if (!card) return;
  var spec = (kind === 'mixture') ? _bmmExplainerMixture() : _bmmExplainerGenExact();
  _BMM_EXPLAINER_LATEST = spec;

  var startCollapsed = !_BMM_EXPLAINER_OPEN;
  card.className = 'bmm-explainer-card' + (startCollapsed ? ' is-collapsed' : '');

  var html = '';
  html += '<div class="bmm-explainer-head" onclick="toggleBmmExplainer()">';
  html += '  <button type="button" class="bmm-explainer-toggle" aria-label="Toggle BMM parameter reference">';
  html += '    <span class="arrow">' + (startCollapsed ? '▶' : '▼') + '</span>';
  html += '    <span class="label">' + (startCollapsed ? 'Show' : 'Hide') + '</span>';
  html += '  </button>';
  html += '  <div class="bmm-explainer-title">BMM Parameter Reference</div>';
  html += '  <div class="bmm-explainer-subtitle">' + spec.title + '</div>';
  html += '  <div class="bmm-explainer-intro">' + spec.intro + '</div>';
  html += '  <div class="bmm-explainer-legend">';
  for (var t in _BMM_TAG_LABELS) {
    html += '<span class="bmm-tag ' + _BMM_TAG_LABELS[t].cls + '">' + _BMM_TAG_LABELS[t].label + '</span>';
  }
  html += '  </div>';
  html += '</div>';

  // Body wraps an .inner div so the grid-template-rows collapse transition
  // works (the child needs min-height:0 + overflow:hidden, the parent toggles
  // grid-template-rows between 1fr and 0fr).
  html += '<div class="bmm-explainer-body"><div class="bmm-explainer-inner">';
  for (var i = 0; i < spec.sections.length; i++) {
    var sec = spec.sections[i];
    html += '<div class="bmm-explainer-section">';
    html += '  <div class="bmm-explainer-section-title">' + sec.heading + '</div>';
    if (sec.blurb) html += '  <div class="bmm-explainer-blurb">' + sec.blurb + '</div>';
    html += '  <div class="bmm-explainer-params">';
    for (var j = 0; j < sec.params.length; j++) {
      var p = sec.params[j];
      var tag = _BMM_TAG_LABELS[p.tag] || _BMM_TAG_LABELS.market;
      var coord = i + ':' + j;
      html += '<div class="bmm-explainer-param" tabindex="0" role="button" data-coord="' + coord + '"';
      html += ' onclick="openBmmParamModal(\'' + coord + '\')"';
      html += ' onkeydown="if(event.key===\'Enter\'||event.key===\' \'){event.preventDefault();openBmmParamModal(\'' + coord + '\');}">';
      html += '  <div class="bmm-explainer-param-head">';
      html += '    <span class="bmm-explainer-param-name">' + p.name + '</span>';
      html += '    <span class="bmm-tag ' + tag.cls + '">' + tag.label + '</span>';
      html += '  </div>';
      html += '  <div class="bmm-explainer-param-desc">' + p.desc + '</div>';
      html += '</div>';
    }
    html += '  </div>';
    html += '</div>';
  }
  html += '</div></div>';   // close .bmm-explainer-inner, .bmm-explainer-body
  card.innerHTML = html;
}

// Open a modal with the full detail / formula / example for the clicked param.
function openBmmParamModal(coord) {
  if (!_BMM_EXPLAINER_LATEST) return;
  var parts = coord.split(':');
  var sec = _BMM_EXPLAINER_LATEST.sections[parseInt(parts[0], 10)];
  if (!sec) return;
  var p = sec.params[parseInt(parts[1], 10)];
  if (!p) return;
  var tag = _BMM_TAG_LABELS[p.tag] || _BMM_TAG_LABELS.market;

  var modal = document.getElementById('bmmParamModal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'bmmParamModal';
    modal.className = 'bmm-param-modal';
    modal.addEventListener('click', function (e) {
      if (e.target === modal) closeBmmParamModal();
    });
    document.body.appendChild(modal);
  }

  var body = '';
  body += '<div class="bmm-param-modal-card" role="dialog" aria-modal="true">';
  body += '  <div class="bmm-param-modal-head">';
  body += '    <button type="button" class="bmm-param-modal-close" onclick="closeBmmParamModal()" aria-label="Close">✕</button>';
  body += '    <div class="bmm-param-modal-title">';
  body += '      <span>' + p.name + '</span>';
  body += '      <span class="bmm-tag ' + tag.cls + '">' + tag.label + '</span>';
  body += '    </div>';
  body += '    <div style="font-size:0.78rem; color:var(--text-muted); margin-top:2px;">' + sec.heading + '</div>';
  body += '  </div>';

  body += '  <div class="bmm-param-modal-section">';
  body += '    <div class="bmm-param-modal-section-title">What it does</div>';
  body += '    <div class="bmm-param-modal-body">' + (p.detail || p.desc) + '</div>';
  body += '  </div>';

  if (p.formula) {
    body += '  <div class="bmm-param-modal-section">';
    body += '    <div class="bmm-param-modal-section-title">Formula</div>';
    body += '    <div class="bmm-param-modal-formula" data-tex="' + _escAttr(p.formula) + '"></div>';
    body += '  </div>';
  }

  if (p.example) {
    body += '  <div class="bmm-param-modal-section">';
    body += '    <div class="bmm-param-modal-section-title">Example</div>';
    body += '    <div class="bmm-param-modal-example">' + p.example + '</div>';
    body += '  </div>';
  }

  body += '</div>';
  modal.innerHTML = body;
  // Typeset KaTeX while the modal is still fading in (no flicker — the modal
  // starts at opacity 0, KaTeX is fast, layout settles before the .is-open
  // transition begins).
  _renderTexElements(modal);
  // Defer the .is-open class until the next animation frame so the browser
  // captures the "closed" baseline state and the transition runs reliably.
  var raf = (typeof requestAnimationFrame === 'function')
    ? requestAnimationFrame
    : function (fn) { return setTimeout(fn, 16); };
  raf(function () {
    modal.classList.add('is-open');
    var closeBtn = modal.querySelector('.bmm-param-modal-close');
    if (closeBtn && closeBtn.focus) { try { closeBtn.focus(); } catch (e) {} }
  });
}

function closeBmmParamModal() {
  var modal = document.getElementById('bmmParamModal');
  if (modal) modal.classList.remove('is-open');
}

// Global ESC handler for the modal.
if (typeof document !== 'undefined') {
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') closeBmmParamModal();
  });
}

// Auto-render on initial load (Gen·exact by default) once the DOM exists.
(function () {
  if (typeof document === 'undefined') return;
  var run = function () {
    var sel = document.getElementById('setupBmmBeliefKind');
    var kind = sel ? sel.value : 'gen_exact';
    if (typeof renderBmmExplainer === 'function') renderBmmExplainer(kind);
    // Ensure mixture-only fields are hidden on first paint.
    if (typeof onBmmBeliefKindChange === 'function' && sel) onBmmBeliefKindChange(sel);
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', run);
  } else {
    run();
  }
})();
