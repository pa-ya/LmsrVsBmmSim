// ============================================================
// DekantPM Comparison — Selling tab
// ============================================================
// Selling is fundamentally different from buying for BMM: a sell is not a
// fresh distribution but an unwind of an *existing* (mu, sigma)-keyed lot.
// So the Selling tab presents the trader's open positions as cards; picking
// one primes the (mu, sigma) and caps the amount slider at that lot's q.
// Both engines then receive the same (mu, sigma, amount) so the two markets
// stay in lockstep. DualMarket.distributionSell / sellAll are atomic — if
// either engine errors, both legs roll back so the two markets never drift.
// ============================================================

// Currently picked position card: { key, mu, sigma, q } or null.
var selectedSellPosition = null;

function switchToSellingTab() {
  var btn = document.querySelector('#mainTabs .tab[onclick*="selling"]');
  if (btn && typeof switchMainTab === 'function') switchMainTab('selling', btn);
}

// ============================================================
// CHARTS
// ============================================================
function buildSellChartConfig(labels, probData, posData, previewData, colorScheme) {
  var colors = getChartColors();
  var probColor = colorScheme === 'bmm' ? colors.accent : colors.primary;
  var posColor = colors.warning;
  var sellColor = colors.danger;
  var large = isLargeMarket();
  return {
    type: 'line',
    data: {
      labels: labels,
      datasets: [
        { label: 'Probability', data: probData, borderColor: probColor, backgroundColor: probColor + '22',
          borderWidth: 2, pointRadius: 0, pointHoverRadius: large ? 0 : 4, fill: !large,
          tension: large ? 0 : 0.3, yAxisID: 'yProb', order: 1, _datasetKey: 'prob' },
        { label: 'Holdings', data: posData, borderColor: posColor, backgroundColor: posColor + '33',
          borderWidth: 1.5, pointRadius: 0, pointHoverRadius: large ? 0 : 3, fill: !large,
          tension: large ? 0 : 0.3, yAxisID: 'yPos', order: 3, _datasetKey: 'pos' },
        { label: 'Sell Preview', data: previewData, borderColor: sellColor, backgroundColor: sellColor + '22',
          borderWidth: 2, pointRadius: 0, pointHoverRadius: large ? 0 : 3, borderDash: [6, 3],
          fill: !large, tension: large ? 0 : 0.3, yAxisID: 'yPos', order: 2, _datasetKey: 'preview' },
      ],
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: function (ctx) {
              if (ctx.dataset._datasetKey === 'prob') return 'P: ' + (ctx.raw * 100).toFixed(2) + '%';
              if (ctx.dataset._datasetKey === 'preview') return 'Sell: ' + formatCompact(ctx.raw);
              return 'Holdings: ' + formatCompact(ctx.raw);
            },
          },
        },
        zoom: getZoomPluginConfig(),
      },
      scales: {
        x: { ticks: { color: colors.textMuted, font: { size: 9 }, maxRotation: 45, autoSkip: true, maxTicksLimit: 20 },
             grid: { color: colors.grid } },
        yProb: {
          type: 'linear', position: 'left',
          title: { display: true, text: 'Probability', color: colors.textMuted, font: { size: 10 } },
          ticks: { color: colors.textMuted, font: { size: 9 }, callback: function (v) { return (v * 100).toFixed(1) + '%'; } },
          grid: { color: colors.grid }, min: 0,
        },
        yPos: {
          type: 'linear', position: 'right',
          title: { display: true, text: 'Holdings / Sell', color: colors.textMuted, font: { size: 10 } },
          ticks: { color: colors.textMuted, font: { size: 9 } },
          grid: { drawOnChartArea: false }, min: 0,
        },
      },
    },
  };
}

function initSellCharts() {
  if (!dualMarket || !dualMarket.smk) return;
  var labels = dualMarket.smk.getLabels();
  var cProbs = dualMarket.smk.getProbabilities();
  var iProbs = dualMarket.bmm.getProbabilities();
  var empty = [];
  for (var j = 0; j < dualMarket.smk.N; j++) empty.push(0);
  getOrCreateChart('sellCurrentChart', buildSellChartConfig(labels, cProbs, empty.slice(), empty.slice(), 'smk'));
  getOrCreateChart('sellImprovedChart', buildSellChartConfig(labels, iProbs, empty.slice(), empty.slice(), 'bmm'));
  attachChartInteraction('sellCurrentChart');
  attachChartInteraction('sellImprovedChart');
}

function refreshSellCharts() {
  if (!dualMarket || !dualMarket.smk) return;

  // Ensure base charts exist (the tab may not have been visited yet).
  if (!charts['sellCurrentChart']) initSellCharts();

  var traderName = document.getElementById('sellTraderSelect').value;
  var cProbs = dualMarket.smk.getProbabilities();
  var iProbs = dualMarket.bmm.getProbabilities();

  var cHoldings = [], iHoldings = [];
  for (var j = 0; j < dualMarket.smk.N; j++) { cHoldings.push(0); iHoldings.push(0); }
  if (traderName) {
    cHoldings = dualMarket.smk.getTraderHoldingsOnGrid(traderName);
    iHoldings = dualMarket.bmm.getTraderHoldingsOnGrid(traderName);
  }

  var empty = [];
  for (var e = 0; e < dualMarket.smk.N; e++) empty.push(0);

  if (chartMode === 'combined') {
    refreshCombinedSellChart();
  } else {
    var cc = charts['sellCurrentChart'];
    if (cc) {
      cc.data.datasets[0].data = cProbs;
      cc.data.datasets[1].data = cHoldings;
      if (cc.data.datasets[2]) cc.data.datasets[2].data = empty.slice();
      syncChartYAxes(cc);
      cc.update('none');
    }
    var ic = charts['sellImprovedChart'];
    if (ic) {
      ic.data.datasets[0].data = iProbs;
      ic.data.datasets[1].data = iHoldings;
      if (ic.data.datasets[2]) ic.data.datasets[2].data = empty.slice();
      syncChartYAxes(ic);
      ic.update('none');
    }
  }

  refreshSellStats(traderName);
  if (chartMode === 'combined') refreshCombinedSellStats(traderName);
  renderSellPositionsList(traderName);
  syncSelectedPositionWithRegistry(traderName);
  updateSellPreview();
  applyStatsMode();
}

// Combined chart for sell tab — mirrors the trading-tab combined view but
// with a "sell preview" (negative-allocation overlay) instead of buy preview.
function buildCombinedSellChartConfig(labels, cProbs, iProbs, cHoldings, iHoldings,
                                       cPreview, iPreview, uniformProb) {
  var colors = getChartColors();
  var large = isLargeMarket();
  return {
    type: 'line',
    data: {
      labels: labels,
      datasets: [
        { label: 'SMK Prob', data: cProbs, borderColor: colors.primary, backgroundColor: 'transparent',
          borderWidth: 2, pointRadius: 0, fill: false, tension: large ? 0 : 0.3, yAxisID: 'yProb', _datasetKey: 'cProb' },
        { label: 'BMM Prob', data: iProbs, borderColor: colors.accent, backgroundColor: 'transparent',
          borderWidth: 2, pointRadius: 0, fill: false, tension: large ? 0 : 0.3, yAxisID: 'yProb', _datasetKey: 'iProb' },
        { label: 'Holdings', data: cHoldings, borderColor: colors.warning, backgroundColor: colors.warning + '22',
          borderWidth: 1.5, pointRadius: 0, fill: !large, tension: large ? 0 : 0.3, yAxisID: 'yPos', _datasetKey: 'pos' },
        { label: 'SMK Sell', data: cPreview, borderColor: colors.danger, backgroundColor: 'transparent',
          borderWidth: 2, pointRadius: 0, borderDash: [6, 3], fill: false, tension: large ? 0 : 0.3, yAxisID: 'yPos', _datasetKey: 'cPreview' },
        { label: 'BMM Sell', data: iPreview, borderColor: colors.danger, backgroundColor: 'transparent',
          borderWidth: 2, pointRadius: 0, borderDash: [2, 2], fill: false, tension: large ? 0 : 0.3, yAxisID: 'yPos', _datasetKey: 'iPreview' },
      ],
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: { legend: { display: false }, zoom: getZoomPluginConfig() },
      scales: {
        x: { ticks: { color: colors.textMuted, font: { size: 9 } }, grid: { color: colors.grid } },
        yProb: { type: 'linear', position: 'left', min: 0,
          title: { display: true, text: 'Probability', color: colors.textMuted, font: { size: 10 } },
          ticks: { color: colors.textMuted, callback: function (v) { return (v * 100).toFixed(1) + '%'; } },
          grid: { color: colors.grid } },
        yPos: { type: 'linear', position: 'right', min: 0,
          title: { display: true, text: 'Holdings / Sell', color: colors.textMuted, font: { size: 10 } },
          ticks: { color: colors.textMuted }, grid: { drawOnChartArea: false } },
      },
    },
  };
}

function refreshCombinedSellChart() {
  if (!dualMarket || !dualMarket.smk) return;
  var labels = dualMarket.smk.getLabels();
  var cProbs = dualMarket.smk.getProbabilities();
  var iProbs = dualMarket.bmm.getProbabilities();
  var traderName = document.getElementById('sellTraderSelect').value;
  var cHoldings = [], iHoldings = [];
  for (var j = 0; j < dualMarket.smk.N; j++) { cHoldings.push(0); iHoldings.push(0); }
  if (traderName) {
    cHoldings = dualMarket.smk.getTraderHoldingsOnGrid(traderName);
    iHoldings = dualMarket.bmm.getTraderHoldingsOnGrid(traderName);
  }
  var empty = [];
  for (var e = 0; e < dualMarket.smk.N; e++) empty.push(0);
  var config = buildCombinedSellChartConfig(labels, cProbs, iProbs, cHoldings, iHoldings,
    empty.slice(), empty.slice(), 1 / dualMarket.smk.N);
  getOrCreateChart('sellCombinedChart', config);
  attachChartInteraction('sellCombinedChart');
}

// ============================================================
// POSITION STATS (mirror of refreshDistStats, sell variant labels)
// ============================================================
function refreshSellStats(traderName) {
  if (!dualMarket || !dualMarket.smk) return;
  var cGrid = document.getElementById('sellStatsCurrentGrid');
  var iGrid = document.getElementById('sellStatsImprovedGrid');
  if (!traderName) {
    var emptyHtml = '<div class="result-item"><div class="result-label">Select a trader</div><div class="result-value">—</div></div>';
    if (cGrid) cGrid.innerHTML = emptyHtml;
    if (iGrid) iGrid.innerHTML = emptyHtml;
    return;
  }
  var portfolios = dualMarket.getPortfolios(traderName, solvencyAwareStats);
  if (!portfolios) return;
  var cp = portfolios.smk, ip = portfolios.bmm;

  function statsHtml(p, engine) {
    var eng = engine === 'smk' ? dualMarket.smk : dualMarket.bmm;
    var k = eng.getPool();
    var pnlClass = p.unrealizedPnL >= 0 ? 'positive' : 'negative';
    var poolLabel = engine === 'smk' ? 'Vault' : 'MM Cash';
    var holdingsLabel = engine === 'smk' ? 'Holdings' : 'Σ Shares (q)';
    var common = '' +
      '<div class="result-item"><div class="result-label">' + poolLabel + '</div><div class="result-value">' + formatCompact(k) + '</div></div>' +
      '<div class="result-item"><div class="result-label">Wallet</div><div class="result-value">' + formatCompact(p.wallet) + '</div></div>' +
      '<div class="result-item"><div class="result-label">' + holdingsLabel + '</div><div class="result-value">' + formatCompact(p.totalHoldings) + '</div></div>' +
      '<div class="result-item"><div class="result-label">E[Payout]</div><div class="result-value">' + formatCompact(p.expectedPayout) + '</div></div>' +
      '<div class="result-item"><div class="result-label">Peak Payout</div><div class="result-value">' + formatCompact(p.peakPayout) + '</div></div>' +
      '<div class="result-item"><div class="result-label">Spent</div><div class="result-value" style="color:var(--danger)">' + formatCompact(p.totalSpent) + '</div></div>' +
      '<div class="result-item"><div class="result-label">Received</div><div class="result-value" style="color:var(--success)">' + formatCompact(p.totalReceived) + '</div></div>' +
      '<div class="result-item"><div class="result-label">Unreal. PnL</div><div class="result-value ' + pnlClass + '">' + formatPnl(p.unrealizedPnL) + '</div></div>';
    if (engine === 'bmm') {
      var reserve = eng.getReserve();
      var expLiab = eng.getExpectedLiability();
      var cover = reserve > 0 ? (k / reserve) : Infinity;
      var coverClass = cover < 1.2 ? 'negative' : 'positive';
      var coverStr = isFinite(cover) ? cover.toFixed(2) + 'x' : '∞';
      common += '' +
        '<div class="result-item"><div class="result-label">Belief μ</div><div class="result-value">' + formatCompact(eng.belief.mean()) + '</div></div>' +
        '<div class="result-item"><div class="result-label">Belief σ</div><div class="result-value">' + formatCompact(eng.belief.stddev()) + '</div></div>' +
        '<div class="result-item"><div class="result-label">E[L(θ)]</div><div class="result-value">' + formatCompact(expLiab) + '</div></div>' +
        '<div class="result-item"><div class="result-label">Reserve (VaR)</div><div class="result-value">' + formatCompact(reserve) + '</div></div>' +
        '<div class="result-item"><div class="result-label">Reserve Cover</div><div class="result-value ' + coverClass + '">' + coverStr + '</div></div>';
    }
    return common;
  }

  if (cGrid) cGrid.innerHTML = statsHtml(cp, 'smk');
  if (iGrid) iGrid.innerHTML = statsHtml(ip, 'bmm');
}

function refreshCombinedSellStats(traderName) {
  // Reuse the existing combined-stats renderer if available, with sell IDs.
  var tbl = document.getElementById('sellComparisonTable');
  var stats = document.getElementById('sellStatsCombined');
  if (!tbl || !stats) return;
  if (!traderName || !dualMarket || !dualMarket.initialized) {
    tbl.innerHTML = '<thead><tr><th>Select a trader</th></tr></thead>';
    return;
  }
  var portfolios = dualMarket.getPortfolios(traderName, solvencyAwareStats);
  if (!portfolios) return;
  var cp = portfolios.smk, ip = portfolios.bmm;
  var html = '<thead><tr><th>Metric</th>' +
    '<th style="color:var(--primary-light)">Smooth-Kernel</th>' +
    '<th style="color:var(--accent)">BMM</th></tr></thead><tbody>';
  function row(label, a, b) {
    html += '<tr><td style="font-weight:600;color:var(--text-heading);text-align:left;">' + label + '</td>' +
      '<td class="col-current">' + formatCompact(a) + '</td>' +
      '<td class="col-improved">' + formatCompact(b) + '</td></tr>';
  }
  row('Holdings', cp.totalHoldings, ip.totalHoldings);
  row('E[Payout]', cp.expectedPayout, ip.expectedPayout);
  row('Peak Payout', cp.peakPayout, ip.peakPayout);
  row('Wallet', cp.wallet, ip.wallet);
  row('Spent', cp.totalSpent, ip.totalSpent);
  row('Received', cp.totalReceived, ip.totalReceived);
  row('Unreal. PnL', cp.unrealizedPnL, ip.unrealizedPnL);
  html += '</tbody>';
  tbl.innerHTML = html;
}

// ============================================================
// SELL PREVIEW (live, mirrors the buy preview but with negative q)
// ============================================================
function computeSellPreview(engine, mu, sigma, totalTokens) {
  // No native preview method for sells — synthesise by snapshotting state,
  // running the sell, reading the result, then restoring. This is the same
  // pattern the orchestrator uses for atomic dual-trade rollback, so it is
  // mathematically exact rather than an approximation.
  if (!engine || totalTokens <= 0) return null;
  if (typeof engine.getState !== 'function') return null;
  var traderName = document.getElementById('sellTraderSelect').value;
  if (!traderName) return null;

  var snap = engine.getState();
  var prevWallet = globalTraders[traderName] ? globalTraders[traderName].wallet : 0;
  // Mirror DualMarket._setWallets — we need a wallet to be present.
  if (!globalTraders[traderName]) globalTraders[traderName] = { wallet: 0 };

  var r = engine.distributionSell(traderName, mu, sigma, totalTokens);
  // Restore state immediately so the preview is non-mutating.
  engine.loadState(snap);
  globalTraders[traderName].wallet = prevWallet;
  if (engine.engineKind === 'smk' || !engine.engineKind) engine.engineKind = engine.engineKind || 'smk';
  return r && !r.error ? r : null;
}

function updateSellPreview() {
  if (!dualMarket || !dualMarket.smk) return;
  var splitPanel = document.getElementById('sellPreviewStats');
  var combinedPanel = document.getElementById('sellPreviewCombined');

  if (!selectedSellPosition) {
    if (splitPanel) splitPanel.style.display = 'none';
    if (combinedPanel) combinedPanel.style.display = 'none';
    paintSellPreviewCurves(null, null);
    return;
  }

  var amount = parseFloat(document.getElementById('sellAmountInput').value);
  if (!isFinite(amount) || amount <= 0) {
    if (splitPanel) splitPanel.style.display = 'none';
    if (combinedPanel) combinedPanel.style.display = 'none';
    paintSellPreviewCurves(null, null);
    return;
  }
  amount = Math.min(amount, selectedSellPosition.q);

  var mu = selectedSellPosition.mu;
  var sigma = selectedSellPosition.sigma;
  var cPrev = computeSellPreview(dualMarket.smk, mu, sigma, amount);
  var iPrev = computeSellPreview(dualMarket.bmm, mu, sigma, amount);

  paintSellPreviewCurves(cPrev, iPrev);
  paintSellPreviewStats(cPrev, iPrev);
}

function paintSellPreviewCurves(cPrev, iPrev) {
  if (!dualMarket || !dualMarket.smk) return;
  var empty = [];
  for (var j = 0; j < dualMarket.smk.N; j++) empty.push(0);
  function abs(arr) {
    if (!arr) return empty.slice();
    var o = [];
    for (var k = 0; k < arr.length; k++) o.push(Math.abs(arr[k]));
    return o;
  }
  if (chartMode === 'combined') {
    var xc = charts['sellCombinedChart'];
    if (xc) {
      xc.data.datasets[3].data = abs(cPrev && cPrev.tokensPerBin);
      xc.data.datasets[4].data = abs(iPrev && iPrev.tokensPerBin);
      syncChartYAxes(xc);
      xc.update('none');
    }
  } else {
    var cc = charts['sellCurrentChart'];
    if (cc && cc.data.datasets[2]) {
      cc.data.datasets[2].data = abs(cPrev && cPrev.tokensPerBin);
      syncChartYAxes(cc);
      cc.update('none');
    }
    var ic = charts['sellImprovedChart'];
    if (ic && ic.data.datasets[2]) {
      ic.data.datasets[2].data = abs(iPrev && iPrev.tokensPerBin);
      syncChartYAxes(ic);
      ic.update('none');
    }
  }
}

function paintSellPreviewStats(cPrev, iPrev) {
  var splitPanel = document.getElementById('sellPreviewStats');
  var combinedPanel = document.getElementById('sellPreviewCombined');
  var isCombined = chartMode === 'combined';

  function unwrapStats(p) {
    if (!p) return null;
    var tokensSold = typeof p.totalSold === 'number' ? p.totalSold : 0;
    var grossOut = typeof p.grossOut === 'number' ? p.grossOut : (typeof p.collateralOut === 'number' ? p.collateralOut + (p.fee || 0) : 0);
    var net = typeof p.collateralOut === 'number' ? p.collateralOut : (grossOut - (p.fee || 0));
    var fee = typeof p.fee === 'number' ? p.fee : Math.max(0, grossOut - net);
    return { tokensSold: tokensSold, gross: grossOut, fee: fee, net: net };
  }

  var cStats = unwrapStats(cPrev);
  var iStats = unwrapStats(iPrev);

  if (!cStats && !iStats) {
    if (splitPanel) splitPanel.style.display = 'none';
    if (combinedPanel) combinedPanel.style.display = 'none';
    return;
  }

  function statsHtml(s) {
    if (!s) return '<div class="result-item"><div class="result-label">No preview</div><div class="result-value">—</div></div>';
    return '' +
      '<div class="result-item"><div class="result-label">Tokens Sold</div><div class="result-value">' + formatCompact(s.tokensSold) + '</div></div>' +
      '<div class="result-item"><div class="result-label">Gross</div><div class="result-value">' + formatCompact(s.gross) + '</div></div>' +
      (s.fee > 0 ? '<div class="result-item"><div class="result-label">Fee</div><div class="result-value" style="color:var(--warning)">' + formatCompact(s.fee) + '</div></div>' : '') +
      '<div class="result-item"><div class="result-label">Net Receive</div><div class="result-value" style="color:var(--success)">' + formatCompact(s.net) + '</div></div>';
  }

  if (isCombined) {
    if (splitPanel) splitPanel.style.display = 'none';
    if (combinedPanel) {
      combinedPanel.style.display = '';
      var table = document.getElementById('sellPreviewComparisonTable');
      var cs = cStats || { tokensSold: 0, gross: 0, fee: 0, net: 0 };
      var is = iStats || { tokensSold: 0, gross: 0, fee: 0, net: 0 };
      var rows = [
        { label: 'Tokens Sold', c: cs.tokensSold, i: is.tokensSold },
        { label: 'Gross', c: cs.gross, i: is.gross },
        { label: 'Fee', c: cs.fee, i: is.fee },
        { label: 'Net Receive', c: cs.net, i: is.net },
      ];
      var html = '<thead><tr><th>Preview</th>' +
        '<th style="color:var(--primary-light)">Smooth-Kernel</th>' +
        '<th style="color:var(--accent)">BMM</th><th>Delta</th></tr></thead><tbody>';
      for (var r = 0; r < rows.length; r++) {
        var d = rows[r].i - rows[r].c;
        var dCls = Math.abs(d) < 0.005 ? '' : (d >= 0 ? 'positive' : 'negative');
        html += '<tr><td style="font-weight:600;color:var(--text-heading);text-align:left;">' + rows[r].label + '</td>' +
          '<td class="col-current">' + formatCompact(rows[r].c) + '</td>' +
          '<td class="col-improved">' + formatCompact(rows[r].i) + '</td>' +
          '<td class="col-delta ' + dCls + '">' + (d >= 0 ? '+' : '') + formatCompact(d) + '</td></tr>';
      }
      html += '</tbody>';
      if (table) table.innerHTML = html;
    }
  } else {
    if (combinedPanel) combinedPanel.style.display = 'none';
    if (splitPanel) {
      splitPanel.style.display = '';
      document.getElementById('sellPreviewCurrentGrid').innerHTML = statsHtml(cStats);
      document.getElementById('sellPreviewImprovedGrid').innerHTML = statsHtml(iStats);
    }
  }
  applyStatsMode();
}

// ============================================================
// POSITION LIST (cards) + selection
// ============================================================
function renderSellPositionsList(traderName) {
  var grid = document.getElementById('sellPositionsGrid');
  var count = document.getElementById('sellPositionsCount');
  if (!grid) return;

  if (!traderName || !dualMarket || !dualMarket.initialized) {
    grid.innerHTML = '';
    if (count) count.textContent = '— select a trader —';
    return;
  }
  var lots = dualMarket.getTraderLots(traderName);
  if (count) count.textContent = lots.length + ' open position' + (lots.length === 1 ? '' : 's');
  if (!lots.length) {
    grid.innerHTML = '<div class="positions-empty">No open positions for this trader.</div>';
    return;
  }

  var html = '';
  for (var i = 0; i < lots.length; i++) {
    var lot = lots[i];
    var sel = selectedSellPosition && selectedSellPosition.key === lot.key ? ' is-selected' : '';
    var curveSvg = buildPositionMiniCurve(lot.mu, lot.sigma);
    var floored = lot.bidFloored ? '<div class="positions-card-row positions-card-warn" title="MM bid floored at 0 — selling now returns ~0">⚠ bid floored</div>' : '';
    html += '<div class="positions-card-item' + sel + '" data-key="' + lot.key + '" onclick="selectSellPosition(\'' + lot.key + '\')">' +
      '<div class="positions-card-svg">' + curveSvg + '</div>' +
      '<div class="positions-card-body">' +
        '<div class="positions-card-row positions-card-title-row">' +
          '<span class="positions-card-tag">μ</span><span class="positions-card-val">' + lot.mu.toFixed(2) + '</span>' +
          '<span class="positions-card-tag">σ</span><span class="positions-card-val">' + lot.sigma.toFixed(2) + '</span>' +
        '</div>' +
        '<div class="positions-card-row">' +
          '<span class="positions-card-tag">Q</span><span class="positions-card-val">' + formatCompact(lot.q) + '</span>' +
          '<span class="positions-card-tag" style="margin-left:auto">est. $</span><span class="positions-card-val" style="color:var(--success)">' + formatCompact(lot.grossEst) + '</span>' +
        '</div>' +
        '<div class="positions-card-row positions-card-meta">' +
          '<span title="Current per-share fair">fair ' + formatCompact(lot.fair) + '</span>' +
          '<span title="Estimated per-share bid">bid ' + formatCompact(lot.bid) + '</span>' +
        '</div>' +
        floored +
      '</div>' +
    '</div>';
  }
  grid.innerHTML = html;
}

// Tiny inline-SVG Gaussian sparkline for each position card. The curve uses
// the lot's (mu, sigma) projected onto a fixed unit box so all cards share
// the same visual scale — only the bump's center/width changes.
function buildPositionMiniCurve(mu, sigma) {
  if (!dualMarket || !dualMarket.smk) return '';
  var w = 120, h = 60;
  var rangeMin = dualMarket.smk.rangeMin;
  var rangeMax = dualMarket.smk.rangeMax;
  var span = rangeMax - rangeMin || 1;
  var sigma2 = 2 * sigma * sigma;
  var points = [];
  var n = 64;
  // Build a filled-area curve (visually richer than a bare polyline).
  var areaPts = [];
  for (var i = 0; i <= n; i++) {
    var x = rangeMin + (i / n) * span;
    var y = Math.exp(-((x - mu) * (x - mu)) / sigma2);
    var sx = (i / n) * w;
    var sy = h - (y * (h - 6)) - 3;
    points.push(sx.toFixed(1) + ',' + sy.toFixed(1));
    areaPts.push(sx.toFixed(1) + ',' + sy.toFixed(1));
  }
  areaPts.push(w.toFixed(1) + ',' + h.toFixed(1));
  areaPts.push('0,' + h.toFixed(1));
  // Vertical guide at μ so the user can spot the center at a glance.
  var muFrac = (mu - rangeMin) / span;
  var muX = (muFrac * w).toFixed(1);
  return '<svg viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none" class="positions-card-spark">' +
    '<polygon points="' + areaPts.join(' ') + '" fill="currentColor" fill-opacity="0.18"/>' +
    '<polyline points="' + points.join(' ') + '" fill="none" stroke="currentColor" stroke-width="1.8"/>' +
    '<line x1="' + muX + '" y1="0" x2="' + muX + '" y2="' + h + '" stroke="currentColor" stroke-opacity="0.45" stroke-dasharray="2,2" stroke-width="0.8"/>' +
    '</svg>';
}

function selectSellPosition(key) {
  var traderName = document.getElementById('sellTraderSelect').value;
  if (!traderName) return;
  var lots = dualMarket.getTraderLots(traderName);
  var picked = null;
  for (var i = 0; i < lots.length; i++) if (lots[i].key === key) { picked = lots[i]; break; }
  if (!picked) return;
  selectedSellPosition = { key: picked.key, mu: picked.mu, sigma: picked.sigma, q: picked.q };

  // Update controls.
  var slider = document.getElementById('sellAmountSlider');
  var input = document.getElementById('sellAmountInput');
  var maxLabel = document.getElementById('sellAmountMaxLabel');
  var pill = document.getElementById('sellSelectedPill');
  var btn = document.getElementById('sellExecuteBtn');
  if (slider) {
    slider.disabled = false;
    slider.min = '0';
    slider.max = String(Math.max(1, picked.q));
    slider.step = String(Math.max(0.01, picked.q / 1000));
    slider.value = String(picked.q);
  }
  if (input) {
    input.disabled = false;
    input.min = '0';
    input.max = String(picked.q);
    input.value = String(picked.q.toFixed(4));
  }
  if (maxLabel) maxLabel.textContent = '(max ' + formatCompact(picked.q) + ')';
  if (btn) btn.disabled = false;
  if (pill) {
    pill.innerHTML = '<span class="sell-selected-tag">μ</span><span class="sell-selected-val">' + picked.mu.toFixed(2) + '</span>' +
      '<span class="sell-selected-tag">σ</span><span class="sell-selected-val">' + picked.sigma.toFixed(2) + '</span>' +
      '<span class="sell-selected-tag">Q</span><span class="sell-selected-val">' + formatCompact(picked.q) + '</span>';
  }

  renderSellPositionsList(traderName);
  updateSellPreview();
}

function deselectSellPosition() {
  selectedSellPosition = null;
  var slider = document.getElementById('sellAmountSlider');
  var input = document.getElementById('sellAmountInput');
  var maxLabel = document.getElementById('sellAmountMaxLabel');
  var pill = document.getElementById('sellSelectedPill');
  var btn = document.getElementById('sellExecuteBtn');
  if (slider) { slider.disabled = true; slider.value = '0'; }
  if (input) { input.disabled = true; input.value = '0'; }
  if (maxLabel) maxLabel.textContent = '';
  if (btn) btn.disabled = true;
  if (pill) pill.innerHTML = '<span class="sell-selected-empty">— none — pick a position below</span>';
  updateSellPreview();
}

// If the active trader changes, or a sell finishes and a lot is exhausted,
// drop the stale selection — but try to re-bind to the same key if it still
// exists, so the sell controls don't surprise-reset after a partial sell.
function syncSelectedPositionWithRegistry(traderName) {
  if (!selectedSellPosition) return;
  if (!traderName) { deselectSellPosition(); return; }
  var lots = dualMarket.getTraderLots(traderName);
  for (var i = 0; i < lots.length; i++) {
    if (lots[i].key === selectedSellPosition.key) {
      // Refresh cached q (it may have shrunk after a partial sell).
      selectedSellPosition.q = lots[i].q;
      var slider = document.getElementById('sellAmountSlider');
      var input = document.getElementById('sellAmountInput');
      var maxLabel = document.getElementById('sellAmountMaxLabel');
      if (slider) slider.max = String(Math.max(1, lots[i].q));
      if (input) input.max = String(lots[i].q);
      if (maxLabel) maxLabel.textContent = '(max ' + formatCompact(lots[i].q) + ')';
      return;
    }
  }
  deselectSellPosition();
}

// ============================================================
// SELL EXECUTION (atomic across both engines)
// ============================================================
function executeSellSelected() {
  if (!dualMarket || !dualMarket.initialized) return showToast('Create a market first', 'error');
  var traderName = document.getElementById('sellTraderSelect').value;
  if (!traderName) return showToast('Select a trader first', 'error');
  if (!selectedSellPosition) return showToast('Pick an open position below', 'error');

  var amount = parseFloat(document.getElementById('sellAmountInput').value);
  if (!isFinite(amount) || amount <= 0) return showToast('Amount must be > 0', 'error');
  if (amount > selectedSellPosition.q + 1e-6) amount = selectedSellPosition.q;

  var result = dualMarket.distributionSell(traderName, selectedSellPosition.mu, selectedSellPosition.sigma, amount);

  if (result.error) {
    var suffix = result.rolledBack ? ' (both markets rolled back to stay in sync)' : '';
    return showToast(result.error + suffix, 'error');
  }

  var netSmk = result.smk && typeof result.smk.collateralOut === 'number' ? result.smk.collateralOut : 0;
  var netBmm = result.bmm && typeof result.bmm.collateralOut === 'number' ? result.bmm.collateralOut : 0;
  var floorWarn = (result.bmm && result.bmm.bidFloored) ? ' · BMM bid floored at 0' : '';
  showToast(traderName + ' sold ' + formatCompact(amount) +
    ' tokens — SMK $' + formatCompact(netSmk) +
    ' · BMM $' + formatCompact(netBmm) + floorWarn, 'sell');

  refreshSellCharts();
  if (typeof refreshDistCharts === 'function') refreshDistCharts();
  renderTraderList();
}

// Override the trading.js shim — atomic & refreshes the sell tab too.
function executeSellAll() {
  if (!dualMarket || !dualMarket.initialized) return showToast('Create a market first', 'error');
  var traderName = (document.getElementById('sellTraderSelect') && document.getElementById('sellTraderSelect').value) ||
                   (document.getElementById('distTraderSelect') && document.getElementById('distTraderSelect').value);
  if (!traderName) return showToast('Select a trader first', 'error');

  var result = dualMarket.sellAll(traderName);
  if (result.error) {
    var suffix = result.rolledBack ? ' (both markets rolled back to stay in sync)' : '';
    return showToast(result.error + suffix, 'error');
  }
  var smkOut = result.smk && typeof result.smk.collateralOut === 'number' ? result.smk.collateralOut : 0;
  var bmmOut = result.bmm && typeof result.bmm.collateralOut === 'number' ? result.bmm.collateralOut : 0;
  showToast(traderName + ' sold all — SMK $' + formatCompact(smkOut) + ' · BMM $' + formatCompact(bmmOut), 'sell');
  refreshSellCharts();
  if (typeof refreshDistCharts === 'function') refreshDistCharts();
  renderTraderList();
}

// ============================================================
// INPUT WIRING
// ============================================================
(function () {
  function wire() {
    var sel = document.getElementById('sellTraderSelect');
    if (sel) {
      sel.addEventListener('change', function () {
        deselectSellPosition();
        refreshSellCharts();
      });
    }
    var slider = document.getElementById('sellAmountSlider');
    var input = document.getElementById('sellAmountInput');
    if (slider && input) {
      slider.addEventListener('input', function () {
        input.value = slider.value;
        updateSellPreview();
      });
      input.addEventListener('input', function () {
        var v = parseFloat(input.value);
        if (isFinite(v)) {
          if (selectedSellPosition && v > selectedSellPosition.q) v = selectedSellPosition.q;
          slider.value = String(v);
        }
        updateSellPreview();
      });
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
  else wire();
})();
