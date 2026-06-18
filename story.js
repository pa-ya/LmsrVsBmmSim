// ============================================================
// DekantPM Comparison — Stories (market report generator + Markdown preview)
// ============================================================
// Loaded after comparison.js. Two concerns, both pure data processing (no LLM):
//   1. renderMarkdown(md)        -> HTML (small, self-contained MD subset renderer)
//   2. buildStoryMarkdown(dm)    -> a full Markdown narrative of a resolved market
//      built ENTIRELY from dm.history (the action timeline) + final engine state.
// Plus the UI glue: showStoryButton / generateStoryReport / saveStoryReport.
//
// buildStoryMarkdown is intentionally independent of the user's display settings
// (it uses its own deterministic number formatters) so a saved .md is stable.
'use strict';

// ============================================================
// Deterministic formatters (independent of the UI `settings`)
// ============================================================
function _snum(n) {
  if (n == null || isNaN(n) || !isFinite(n)) return '—';
  return Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 });
}
function _ssign(n) {
  if (n == null || isNaN(n) || !isFinite(n)) return '—';
  return n >= 0 ? '+' + _snum(n) : _snum(n);
}
function _spct(n) { // n already in percent units
  if (n == null || isNaN(n) || !isFinite(n)) return '—';
  return n.toFixed(2) + '%';
}
function _sprob(p) { // p in 0..1
  if (p == null || isNaN(p) || !isFinite(p)) return '—';
  return (p * 100).toFixed(2) + '%';
}
function _sround(n, d) {
  if (n == null || isNaN(n) || !isFinite(n)) return '—';
  return Number(n).toFixed(d == null ? 3 : d);
}

// ---- collapsible blocks (emitted as <details>/<summary>; portable Markdown) ----
// title is plain text/markdown; note (optional) renders as a muted italic hint.
function _detailsOpen(title, note) {
  var sum = '**' + title + '**' + (note ? ' _— ' + note + '_' : '');
  return ['<details>', '<summary>' + sum + '</summary>', ''];
}
function _detailsClose() { return ['', '</details>', '']; }

// ---- ASCII bar helpers (for the resolution-profile charts in fenced blocks) ----
var _EIGHTHS = ['', '▏', '▎', '▍', '▌', '▋', '▊', '▉'];
function _bar(value, max, width) {
  if (!(max > 0) || !(value > 0)) return '';
  var frac = Math.max(0, Math.min(1, value / max));
  var eighths = Math.round(frac * width * 8); // total eighth-blocks, rounded
  var whole = Math.floor(eighths / 8), rem = eighths % 8;
  if (whole >= width) { whole = width; rem = 0; }
  var s = '';
  for (var i = 0; i < whole; i++) s += '█';
  if (rem > 0 && whole < width) s += _EIGHTHS[rem];
  return s;
}
function _padEnd(s, len) {
  s = String(s);
  while (s.length < len) s += ' ';
  return s;
}
function _padStart(s, len) {
  s = String(s);
  while (s.length < len) s = ' ' + s;
  return s;
}
function _repeat(ch, n) {
  var s = '';
  for (var i = 0; i < n; i++) s += ch;
  return s;
}
function _ssignpct(n) { // signed percent (already in percent units), unicode minus
  if (n == null || isNaN(n) || !isFinite(n)) return '—';
  return (n >= 0 ? '+' : '−') + Math.abs(n).toFixed(2) + '%';
}

// ============================================================
// 1. MARKDOWN -> HTML  (supports the subset this report emits:
//    headings, tables, bold/italic/inline-code, ordered/unordered lists,
//    blockquotes, horizontal rules, fenced code, paragraphs)
// ============================================================
function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function mdInline(s) {
  s = escapeHtml(s);
  // inline code first (protects its contents from further inline rules)
  s = s.replace(/`([^`]+)`/g, function (_, c) { return '<code>' + c + '</code>'; });
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>');
  // underscore emphasis: only at word boundaries (open after start/space/paren,
  // close before end/space/punct) so snake_case and file_names stay intact.
  s = s.replace(/(^|[\s(])_([^_\n]+?)_(?=$|[\s).,;:!?])/g, '$1<em>$2</em>');
  s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  return s;
}

function _splitRow(line) {
  var t = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return t.split('|').map(function (c) { return c.trim(); });
}

function renderMarkdown(md) {
  var lines = String(md).replace(/\r\n/g, '\n').split('\n');
  var out = [];
  var i = 0, n = lines.length;

  while (i < n) {
    var line = lines[i];

    // fenced code block
    if (/^```/.test(line)) {
      var buf = [];
      i++;
      while (i < n && !/^```/.test(lines[i])) { buf.push(escapeHtml(lines[i])); i++; }
      i++; // skip closing fence
      out.push('<pre><code>' + buf.join('\n') + '</code></pre>');
      continue;
    }

    // raw HTML passthrough for collapsible blocks (<details>/<summary>); the
    // content between them is still rendered as normal Markdown. Saved .md keeps
    // these tags, which GitHub and most viewers render as native collapsibles.
    var ht = line.trim();
    if (/^<details\b[^>]*>$/.test(ht) || ht === '</details>') {
      out.push(ht);
      i++;
      continue;
    }
    var sm = /^<summary>([\s\S]*)<\/summary>$/.exec(ht);
    if (sm) {
      out.push('<summary>' + mdInline(sm[1]) + '</summary>');
      i++;
      continue;
    }

    // table: a row with a pipe followed by a separator row of dashes/colons/pipes
    if (line.indexOf('|') !== -1 && i + 1 < n &&
        /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i + 1])) {
      var header = _splitRow(line);
      i += 2; // skip header + separator
      var rows = [];
      while (i < n && lines[i].indexOf('|') !== -1 && lines[i].trim() !== '') {
        rows.push(_splitRow(lines[i]));
        i++;
      }
      var html = '<table><thead><tr>';
      for (var h = 0; h < header.length; h++) html += '<th>' + mdInline(header[h]) + '</th>';
      html += '</tr></thead><tbody>';
      for (var r = 0; r < rows.length; r++) {
        html += '<tr>';
        for (var c = 0; c < header.length; c++) html += '<td>' + mdInline(rows[r][c] || '') + '</td>';
        html += '</tr>';
      }
      html += '</tbody></table>';
      out.push(html);
      continue;
    }

    // heading
    var hm = /^(#{1,6})\s+(.*)$/.exec(line);
    if (hm) {
      var lvl = hm[1].length;
      out.push('<h' + lvl + '>' + mdInline(hm[2]) + '</h' + lvl + '>');
      i++;
      continue;
    }

    // horizontal rule (standalone --- / *** / ___, no pipes)
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      out.push('<hr>');
      i++;
      continue;
    }

    // blockquote
    if (/^\s*>\s?/.test(line)) {
      var qbuf = [];
      while (i < n && /^\s*>\s?/.test(lines[i])) {
        qbuf.push(mdInline(lines[i].replace(/^\s*>\s?/, '')));
        i++;
      }
      out.push('<blockquote>' + qbuf.join('<br>') + '</blockquote>');
      continue;
    }

    // unordered list
    if (/^\s*[-*]\s+/.test(line)) {
      var ubuf = [];
      while (i < n && /^\s*[-*]\s+/.test(lines[i])) {
        ubuf.push('<li>' + mdInline(lines[i].replace(/^\s*[-*]\s+/, '')) + '</li>');
        i++;
      }
      out.push('<ul>' + ubuf.join('') + '</ul>');
      continue;
    }

    // ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      var obuf = [];
      while (i < n && /^\s*\d+\.\s+/.test(lines[i])) {
        obuf.push('<li>' + mdInline(lines[i].replace(/^\s*\d+\.\s+/, '')) + '</li>');
        i++;
      }
      out.push('<ol>' + obuf.join('') + '</ol>');
      continue;
    }

    // blank line
    if (/^\s*$/.test(line)) { i++; continue; }

    // paragraph (gather consecutive plain lines)
    var pbuf = [];
    while (i < n && lines[i].trim() !== '' &&
           !/^```/.test(lines[i]) && !/^(#{1,6})\s+/.test(lines[i]) &&
           !/^\s*>\s?/.test(lines[i]) && !/^\s*[-*]\s+/.test(lines[i]) &&
           !/^\s*\d+\.\s+/.test(lines[i]) && !/^\s*([-*_])\1{2,}\s*$/.test(lines[i]) &&
           !/^<\/?(details|summary)\b/.test(lines[i].trim()) &&
           lines[i].indexOf('|') === -1) {
      pbuf.push(mdInline(lines[i]));
      i++;
    }
    if (pbuf.length) out.push('<p>' + pbuf.join(' ') + '</p>');
    else { i++; } // safety: avoid infinite loop on an unmatched pipe line
  }

  return out.join('\n');
}

// ============================================================
// 2. STORY REPORT BUILDER  (pure: takes a DualMarket, returns Markdown)
// ============================================================

// Display name for the chosen smooth-kernel variant (left engine).
function _smkName(dm) {
  var v = dm.initConfig && dm.initConfig.fees ? dm.initConfig.fees.smkVariant : 'l2';
  if (v === 'lslmsr') return 'LS-LMSR';
  if (v === 'lmsr') return 'LMSR';
  return 'L2-norm';
}

// Per-engine effect clause from a before/after digest pair.
function _effClause(b, a) {
  if (!b || !a) return 'n/a';
  var dp = a.pool - b.pool;
  var binTxt = (b.peakBin !== a.peakBin)
    ? ('peak bin ' + b.peakBin + '→' + a.peakBin)
    : ('peak bin ' + a.peakBin);
  return 'pool ' + _snum(b.pool) + '→' + _snum(a.pool) + ' (' + _ssign(dp) + '), ' +
    binTxt + ', top ' + _sprob(b.peakProb) + '→' + _sprob(a.peakProb) +
    ', entropy ' + _sround(b.entropy) + '→' + _sround(a.entropy);
}

// Human label for an action.
function _actionLabel(e) {
  var p = e.params || {};
  switch (e.type) {
    case 'create': return 'Market created & seeded';
    case 'join': return e.actor + ' joined (wallet ' + _snum(p.balance) + ')';
    case 'addLiquidity': return e.actor + ' added liquidity ' + _snum(p.amount);
    case 'removeLiquidity': return e.actor + ' removed liquidity ' + _snum(p.amount);
    case 'discreteBuy': return e.actor + ' bought bin ' + p.binIdx + ' for ' + _snum(p.amount);
    case 'discreteSell': return e.actor + ' sold ' + _snum(p.amount) + ' tokens of bin ' + p.binIdx;
    case 'distributionBuy': return e.actor + ' bought Gaussian (μ=' + p.mu + ', σ=' + p.sigma + ') for ' + _snum(p.amount);
    case 'distributionSell': return e.actor + ' sold Gaussian (μ=' + p.mu + ', σ=' + p.sigma + ')';
    case 'sellAll': return e.actor + ' liquidated all positions';
    case 'resolve': return 'Market resolved at ' + p.value;
    default: return e.type;
  }
}

// Composite impact score (Section 1 ranking): collateral moved relative to the
// initial seed, plus shifts in top price / entropy / peak bin (avg of engines).
function _impactScore(e, initLiquidity, N) {
  var b = e.before, a = e.after;
  if (!b || !a) return 0;
  var pool = (Math.abs(a.smk.pool - b.smk.pool) + Math.abs(a.bmm.pool - b.bmm.pool)) / 2;
  var prob = (Math.abs(a.smk.peakProb - b.smk.peakProb) + Math.abs(a.bmm.peakProb - b.bmm.peakProb)) / 2;
  var ent = (Math.abs(a.smk.entropy - b.smk.entropy) + Math.abs(a.bmm.entropy - b.bmm.entropy)) / 2;
  var bin = (Math.abs(a.smk.peakBin - b.smk.peakBin) + Math.abs(a.bmm.peakBin - b.bmm.peakBin)) / 2 / Math.max(1, N);
  return pool / Math.max(1, initLiquidity) + 2 * prob + ent + bin;
}

// Build a name -> payout map (by type) from a resolve payouts array.
function _payoutMap(payouts) {
  var m = { Trader: {}, LP: {} };
  if (!payouts) return m;
  for (var i = 0; i < payouts.length; i++) {
    var p = payouts[i];
    m[p.type][p.name] = p;
  }
  return m;
}

function buildStoryMarkdown(dm) {
  if (!dm || !dm.initialized) return '# Market Story\n\n_No market._';
  var hist = dm.history || [];
  var cfg = dm.initConfig;
  var N = cfg.N, W = cfg.kernelWidth;
  var labels = dm.smk.getLabels();
  var smkName = _smkName(dm);
  var resolved = dm.smk.resolved;
  var cMap = _payoutMap(dm.smk.lastResolvePayouts);
  var iMap = _payoutMap(dm.bmm.lastResolvePayouts);
  var winBin = dm.smk.winningBin;
  var winLabel = labels[winBin] || winBin;

  // state-changing actions only (drop create/join for the highlight ranking)
  var stateActions = hist.filter(function (e) {
    return e.type !== 'create' && e.type !== 'join' && e.type !== 'resolve';
  });

  var md = [];
  function P(s) { md.push(s == null ? '' : s); }

  // ---- Title ----
  P('# Market Story — ' + smkName + ' vs BMM');
  P('');
  P('> A complete, data-derived narrative of this market\'s life — generated by replaying ' +
    'its action timeline (no AI). Left engine: **' + smkName + '** (smooth-kernel AMM, triangular settlement, ' +
    'width ' + W + '). Right engine: **BMM** (Bayesian Market Maker over a Gen·exact belief, GAUSSIAN ' +
    'contracts, reserve-gated solvency). The two engines see the SAME actions but resolve via different ' +
    'mathematics — the SMK leg uses a triangular kernel around the winning bin, the BMM leg uses point-' +
    'evaluation of each lot\'s GAUSSIAN payoff at θ*.');
  P('');
  P('- **Bins / grid (N):** ' + N + '  |  **Range:** [' + cfg.rangeMin + ', ' + cfg.rangeMax + ']  |  **Kernel width (W, SMK):** ' + W);
  P('- **Initial liquidity:** ' + _snum(cfg.liquidity) + '  |  **Trade fee:** ' + cfg.fees.tradeFeeBps +
    ' bps  |  **LP fee share:** ' + cfg.fees.lpFeeSharePct + '%  |  **Redemption fee:** ' + cfg.fees.redemptionFeeBps + ' bps');
  if (cfg.fees.bmmMu0 != null) {
    P('- **BMM init belief:** μ₀ = ' + cfg.fees.bmmMu0 + ', σ₀ = ' + cfg.fees.bmmSigma0 +
      (cfg.fees.bmmLambdas ? ', λ = [' + cfg.fees.bmmLambdas.join(', ') + ']' : ''));
  }
  P('- **Total actions recorded:** ' + hist.length + '  |  **State-changing trades/LP ops:** ' + stateActions.length);
  if (resolved) P('- **Resolved at:** ' + dm.smk.lastResolveValue + ' → winning bin **' + winBin + '** (' + winLabel + ')');
  P('');

  // ============================================================
  // SECTION 1 — Brief narrative
  // ============================================================
  P('## 1. What Happened — The Brief');
  P('');
  P('The market opened with **' + N + '** outcome bins spanning [' + cfg.rangeMin + ', ' + cfg.rangeMax +
    '], seeded with **' + _snum(cfg.liquidity) + '** collateral by **Creator** — the first liquidity provider. ' +
    'The SMK side started at uniform prices (1/' + N + ' ≈ ' + _sprob(1 / N) + ' per bin, entropy 1.000); ' +
    'the BMM side started with a belief PDF centered at μ₀ = ' + (cfg.fees.bmmMu0 != null ? cfg.fees.bmmMu0 : '—') +
    ' and σ₀ = ' + (cfg.fees.bmmSigma0 != null ? cfg.fees.bmmSigma0 : '—') +
    '. The left market priced trades with **' + smkName + '**; the right with the **BMM** ' +
    '(GAUSSIAN-contract bell payoffs, 4-term spread, MC-VaR reserve gate). Both settle independently — ' +
    'SMK via the triangular kernel + claimScale, BMM via point-evaluation of each lot at θ*.');
  P('');

  // Choose highlighted actions: all if few, else top-by-impact + always first & last.
  var MAX_HL = 8;
  var highlights;
  if (stateActions.length <= MAX_HL) {
    highlights = stateActions.slice();
  } else {
    var ranked = stateActions.slice().sort(function (x, y) {
      return _impactScore(y, cfg.liquidity, N) - _impactScore(x, cfg.liquidity, N);
    }).slice(0, MAX_HL);
    var keepSeq = {};
    ranked.forEach(function (e) { keepSeq[e.seq] = true; });
    keepSeq[stateActions[0].seq] = true;
    keepSeq[stateActions[stateActions.length - 1].seq] = true;
    highlights = stateActions.filter(function (e) { return keepSeq[e.seq]; });
    P('_The market had ' + stateActions.length + ' state-changing actions; the ' + highlights.length +
      ' most impactful (by collateral moved and price/entropy shift) are highlighted below, in order._');
    P('');
  }

  // first non-creator LP, if any
  var firstLp = null;
  for (var fi = 0; fi < hist.length; fi++) {
    if (hist[fi].type === 'addLiquidity' && hist[fi].actor !== 'Creator') { firstLp = hist[fi]; break; }
  }
  if (firstLp) {
    P('The first outside liquidity arrived when **' + firstLp.actor + '** added **' + _snum(firstLp.params.amount) +
      '**, deepening both pools (' + smkName + ': pool ' + _snum(firstLp.before.smk.pool) + '→' + _snum(firstLp.after.smk.pool) +
      '; BMM: pool ' + _snum(firstLp.before.bmm.pool) + '→' + _snum(firstLp.after.bmm.pool) + ').');
    P('');
  }

  for (var hl = 0; hl < highlights.length; hl++) {
    var e = highlights[hl];
    P('- **#' + e.seq + ' · ' + _actionLabel(e) + '**');
    P('  - ' + smkName + ': ' + _effClause(e.before.smk, e.after.smk));
    P('  - BMM: ' + _effClause(e.before.bmm, e.after.bmm));
  }
  P('');

  if (resolved) {
    var rEntry = null;
    for (var ri = hist.length - 1; ri >= 0; ri--) { if (hist[ri].type === 'resolve') { rEntry = hist[ri]; break; } }
    var cScale = rEntry && rEntry.result && rEntry.result.smk ? rEntry.result.smk.claimScale : 1;
    var iScale = rEntry && rEntry.result && rEntry.result.bmm ? rEntry.result.bmm.claimScale : 1;
    P('Finally the market **resolved at ' + dm.smk.lastResolveValue + '** (bin ' + winBin + ', ' + winLabel +
      '). The smooth kernel paid the winning bin and its ' + W + ' neighbours on each side. ' +
      'Solvency factor — ' + smkName + ': **' + _sprob(cScale) + '**, BMM: **' + _sprob(iScale) + '** ' +
      '(100% = the vault covered every claim in full; below 100% means trader claims were scaled down to keep the pool solvent).');
    P('');
  }

  // ============================================================
  // SECTION 2 — Tables
  // ============================================================
  P('## 2. The Numbers — Final Tables');
  P('');

  // 2a. Configuration
  P('### 2.1 Market Configuration');
  P('');
  P('| Parameter | Value |');
  P('| :--- | ---: |');
  P('| Bins (N) | ' + N + ' |');
  P('| Range | [' + cfg.rangeMin + ', ' + cfg.rangeMax + '] |');
  P('| Kernel width (W) | ' + W + ' |');
  P('| Initial liquidity | ' + _snum(cfg.liquidity) + ' |');
  P('| Left engine | ' + smkName + (cfg.fees.smkVariant === 'lslmsr' ? ' (sensitivity ' + Math.round(cfg.fees.lsSensitivity * 100) + '%)' : '') + ' |');
  P('| Right engine | BMM |');
  P('| Trade fee | ' + cfg.fees.tradeFeeBps + ' bps |');
  P('| LP fee share | ' + cfg.fees.lpFeeSharePct + '% |');
  P('| Redemption fee | ' + cfg.fees.redemptionFeeBps + ' bps |');
  P('');

  // 2b. Final market state per engine
  var cd = dm._digestEngine(dm.smk), idd = dm._digestEngine(dm.bmm);
  P('### 2.2 Final Market State');
  P('');
  P('| Metric | ' + smkName + ' | BMM |');
  P('| :--- | ---: | ---: |');
  P('| Pool / vault | ' + _snum(cd.pool) + ' | ' + _snum(idd.pool) + ' |');
  P('| Peak bin | ' + cd.peakBin + ' (' + (labels[cd.peakBin] || cd.peakBin) + ') | ' + idd.peakBin + ' (' + (labels[idd.peakBin] || idd.peakBin) + ') |');
  P('| Peak probability | ' + _sprob(cd.peakProb) + ' | ' + _sprob(idd.peakProb) + ' |');
  P('| Mean (E[value]) | ' + _sround(cd.mean, 2) + ' | ' + _sround(idd.mean, 2) + ' |');
  P('| Entropy (norm.) | ' + _sround(cd.entropy) + ' | ' + _sround(idd.entropy) + ' |');
  P('| Accrued LP fees | ' + _snum(cd.lpFees) + ' | ' + _snum(idd.lpFees) + ' |');
  P('| Total trader tokens | ' + _snum(cd.traderTokens) + ' | ' + _snum(idd.traderTokens) + ' |');
  P('');

  if (resolved) {
    // 2c. Trader payouts (collapsed detail)
    var traderNames = Object.keys(cMap.Trader);
    P('### 2.3 Trader Payouts (at resolution, bin ' + winBin + ')');
    P('');
    md.push.apply(md, _detailsOpen('Per-trader payout table',
      traderNames.length + ' trader' + (traderNames.length === 1 ? '' : 's') + ' × both engines — gross, fees, P&L'));
    P('| Trader | Engine | Gross | Fee | Net Payout | Spent | Received | Net P&L | P&L % |');
    P('| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (var t = 0; t < traderNames.length; t++) {
      var nm = traderNames[t];
      var cp = cMap.Trader[nm], ip = iMap.Trader[nm];
      md.push(_payoutRow(nm, smkName, cp));
      if (ip) md.push(_payoutRow(nm, 'BMM', ip));
    }
    md.push.apply(md, _detailsClose());

    // 2d. LP payouts (collapsed detail)
    var lpNames = Object.keys(cMap.LP);
    P('### 2.4 LP Payouts (at resolution)');
    P('');
    md.push.apply(md, _detailsOpen('Per-LP payout table',
      lpNames.length + ' LP' + (lpNames.length === 1 ? '' : 's') + ' × both engines — deposited, withdrawn, final payout'));
    P('| LP | Engine | Deposited | Withdrawn | Final Payout | Net P&L | P&L % |');
    P('| :--- | :--- | ---: | ---: | ---: | ---: | ---: |');
    for (var l = 0; l < lpNames.length; l++) {
      var ln = lpNames[l];
      var clp = cMap.LP[ln], ilp = iMap.LP[ln];
      md.push(_lpRow(ln, smkName, clp));
      if (ilp) md.push(_lpRow(ln, 'BMM', ilp));
    }
    md.push.apply(md, _detailsClose());

    // 2e. Combined (dual-role) summary (collapsed detail)
    var dualNames = traderNames.filter(function (nm) { return cMap.LP[nm]; });
    if (dualNames.length) {
      P('### 2.5 Combined Trader + LP Summary (dual-role participants)');
      P('');
      md.push.apply(md, _detailsOpen('Dual-role participant summary',
        dualNames.length + ' participant' + (dualNames.length === 1 ? '' : 's') + ' who both traded and provided liquidity'));
      P('| Participant | Engine | Trade Payout | LP Payout | Total Payout | Total Spent | Net P&L |');
      P('| :--- | :--- | ---: | ---: | ---: | ---: | ---: |');
      for (var d = 0; d < dualNames.length; d++) {
        var dn = dualNames[d];
        md.push(_combinedRow(dn, smkName, cMap.Trader[dn], cMap.LP[dn]));
        if (iMap.Trader[dn] && iMap.LP[dn]) md.push(_combinedRow(dn, 'BMM', iMap.Trader[dn], iMap.LP[dn]));
      }
      md.push.apply(md, _detailsClose());
    }
  }

  // ============================================================
  // SECTION 3 — Per-user stories
  // ============================================================
  P('## 3. Player by Player');
  P('');
  P('Each participant\'s journey, step by step, on **both** engines — what they did, ' +
    'what it cost or paid, and how their position value (best-case "peak" payout, ' +
    'expected payout, and unrealized P&L) moved after each action.');
  P('');

  // gather every participant (traders + LPs), in first-seen order
  var seen = {}, order = [];
  for (var oi = 0; oi < hist.length; oi++) {
    var ac = hist[oi].actor;
    if (ac && !seen[ac]) { seen[ac] = true; order.push(ac); }
  }
  // Creator may only appear in 'create' — ensure included
  if (!seen['Creator'] && dm.traders['Creator']) order.unshift('Creator');

  for (var u = 0; u < order.length; u++) {
    md.push.apply(md, _userStory(dm, order[u], hist, smkName, cMap, iMap, resolved, winBin));
  }

  // ============================================================
  // SECTION 4 — AMM comparison & verdict
  // ============================================================
  md.push.apply(md, _comparisonSection(dm, hist, stateActions, smkName, cMap, iMap, resolved, winBin, N, W));

  P('');
  P('---');
  P('');
  P('_Report generated by the DekantPM Comparison playground from the recorded action ' +
    'timeline and final engine state. All figures are computed, not estimated — no AI/LLM involved._');

  return md.join('\n');
}

// ---- row helpers (Section 2) ----
function _payoutRow(name, engine, p) {
  if (!p) return '| ' + name + ' | ' + engine + ' | — | — | — | — | — | — | — |';
  var pct = p.spent > 0 ? (p.netPnL / p.spent * 100) : 0;
  return '| ' + name + ' | ' + engine + ' | ' + _snum(p.grossPayout) + ' | ' + _snum(p.fee) +
    ' | ' + _snum(p.payout) + ' | ' + _snum(p.spent) + ' | ' + _snum(p.received) +
    ' | ' + _ssign(p.netPnL) + ' | ' + _spct(pct) + ' |';
}
function _lpRow(name, engine, p) {
  if (!p) return '| ' + name + ' | ' + engine + ' | — | — | — | — | — |';
  var pct = p.spent > 0 ? (p.netPnL / p.spent * 100) : 0;
  return '| ' + name + ' | ' + engine + ' | ' + _snum(p.spent) + ' | ' + _snum(p.received) +
    ' | ' + _snum(p.payout) + ' | ' + _ssign(p.netPnL) + ' | ' + _spct(pct) + ' |';
}
function _combinedRow(name, engine, tr, lp) {
  var totalPayout = tr.payout + lp.payout;
  var totalSpent = tr.spent + lp.spent;
  var netPnL = tr.netPnL + lp.netPnL;
  return '| ' + name + ' | ' + engine + ' | ' + _snum(tr.payout) + ' | ' + _snum(lp.payout) +
    ' | ' + _snum(totalPayout) + ' | ' + _snum(totalSpent) + ' | ' + _ssign(netPnL) + ' |';
}

// ---- per-user narrative (Section 3) ----
function _userStory(dm, name, hist, smkName, cMap, iMap, resolved, winBin) {
  var out = [];
  var acts = hist.filter(function (e) { return e.actor === name && e.type !== 'join'; });
  var joinEntry = hist.filter(function (e) { return e.actor === name && e.type === 'join'; })[0];
  var isCreator = (name === 'Creator');
  var isLp = (dm.smk.lpProviders[name] || dm.bmm.lpProviders[name]);
  var roleBits = [];
  if (acts.some(function (e) { return /Buy|Sell|sellAll|discrete|distribution/.test(e.type); })) roleBits.push('Trader');
  if (isLp || isCreator) roleBits.push('LP');
  var role = roleBits.length ? roleBits.join(' + ') : 'Participant';

  // collapsed by default; the summary carries name, role and (if resolved) the
  // bottom-line net P&L on each engine so the headline reads without expanding.
  var teaser = acts.length + ' action' + (acts.length === 1 ? '' : 's');
  if (resolved) {
    var cNet = (cMap.Trader[name] ? cMap.Trader[name].netPnL : 0) + (cMap.LP[name] ? cMap.LP[name].netPnL : 0);
    var iNet = (iMap.Trader[name] ? iMap.Trader[name].netPnL : 0) + (iMap.LP[name] ? iMap.LP[name].netPnL : 0);
    teaser += ' · net P&L ' + smkName + ' ' + _ssign(cNet) + ' / BMM ' + _ssign(iNet);
  }
  out.push.apply(out, _detailsOpen(name + ' (' + role + ')', teaser));
  var startWallet = dm.traders[name] ? dm.traders[name].initialBalance : 0;
  if (isCreator) {
    out.push('**Creator** seeded the market with **' + _snum(dm.initConfig.liquidity) +
      '** collateral, becoming the founding LP on both engines.');
  } else if (joinEntry) {
    out.push(name + ' joined with a wallet of **' + _snum(startWallet) + '**.');
  }
  out.push('');

  if (!acts.length) {
    out.push('_No state-changing actions beyond joining._');
    out.push('');
  } else {
    for (var i = 0; i < acts.length; i++) {
      var e = acts[i];
      out.push('**Step ' + (i + 1) + ' — #' + e.seq + ': ' + _actionLabel(e) + '**');
      out.push('');
      var rc = e.result ? e.result.smk : null;
      var ri = e.result ? e.result.bmm : null;
      out.push('| Engine | What it cost / paid | Tokens Δ | Best-case peak payout | E[payout] now | Unrealized P&L now |');
      out.push('| :--- | ---: | ---: | ---: | ---: | ---: |');
      out.push(_userStepRow(smkName, e, rc, e.actorState ? e.actorState.trader.smk : null));
      out.push(_userStepRow('BMM', e, ri, e.actorState ? e.actorState.trader.bmm : null));
      out.push('');
      // LP value line if this user is an LP and we captured an LP snapshot
      if (e.actorState && e.actorState.lp) {
        var clp = e.actorState.lp.smk, ilp = e.actorState.lp.bmm;
        if (clp || ilp) {
          out.push('  - _LP position value_ — ' + smkName + ': ' +
            (clp ? _snum(clp.currentValue) + ' (P&L ' + _ssign(clp.unrealizedPnL) + ')' : '—') +
            '; BMM: ' + (ilp ? _snum(ilp.currentValue) + ' (P&L ' + _ssign(ilp.unrealizedPnL) + ')' : '—'));
          out.push('');
        }
      }
    }
  }

  // final outcome from resolve payouts
  if (resolved) {
    var ct = cMap.Trader[name], it = iMap.Trader[name];
    var cl = cMap.LP[name], il = iMap.LP[name];
    var bits = [];
    if (ct || it) {
      bits.push('as a **trader** — ' + smkName + ' net P&L ' + (ct ? _ssign(ct.netPnL) : '—') +
        ', BMM ' + (it ? _ssign(it.netPnL) : '—'));
    }
    if (cl || il) {
      bits.push('as an **LP** — ' + smkName + ' net P&L ' + (cl ? _ssign(cl.netPnL) : '—') +
        ', BMM ' + (il ? _ssign(il.netPnL) : '—'));
    }
    if (bits.length) {
      out.push('**Outcome at resolution (bin ' + winBin + '):** ' + bits.join('; ') + '.');
      out.push('');
    }
  }
  out.push.apply(out, _detailsClose());
  return out;
}

function _userStepRow(engine, e, res, pf) {
  var costTxt = '—', tokTxt = '—';
  if (res) {
    if (typeof res.cost === 'number') costTxt = '−' + _snum(res.cost) + ' (buy)';
    else if (typeof res.collateralOut === 'number') costTxt = '+' + _snum(res.collateralOut) + ' (sell)';
    if (typeof res.totalTokens === 'number') tokTxt = '+' + _snum(res.totalTokens);
    else if (typeof res.tokensOut === 'number') tokTxt = '+' + _snum(res.tokensOut);
    else if (typeof res.tokensReturned === 'number') tokTxt = '−' + _snum(res.tokensReturned);
    else if (typeof res.totalSold === 'number') tokTxt = '−' + _snum(res.totalSold);
    else if (typeof res.amount === 'number' && (e.type === 'addLiquidity' || e.type === 'removeLiquidity'))
      tokTxt = 'LP ' + (e.type === 'addLiquidity' ? '+' : '−') + _snum(res.amount);
  }
  var peakTxt = pf && typeof pf.peakPayout === 'number' ? _snum(pf.peakPayout) : '—';
  var expTxt = pf && typeof pf.expectedPayout === 'number' ? _snum(pf.expectedPayout) : '—';
  var pnlTxt = pf && typeof pf.unrealizedPnL === 'number' ? _ssign(pf.unrealizedPnL) : '—';
  return '| ' + engine + ' | ' + costTxt + ' | ' + tokTxt + ' | ' + peakTxt + ' | ' + expTxt + ' | ' + pnlTxt + ' |';
}

// ---- resolution profile: smooth-kernel settlement + per-engine belief (Section 4) ----
// Builds two Markdown ASCII bar charts (the shared triangular kernel, then each
// engine's final belief under it) plus a delta-metrics table. The kernel is
// identical for both engines (settlement is shared); what differs is where each
// AMM left its probability mass relative to where the payout actually lands.
function _resolutionProfileSection(dm, smkName, N, W, winBin) {
  var out = [];
  // The triangular settlement kernel belongs to the SMK leg (BMM resolves
  // via point-evaluation of the GAUSSIAN payoff, no kernel). Read shape and
  // labels from .smk so the chart shows the actual smooth kernel.
  var kernel = dm.smk.getSettlementKernel(winBin);
  var cp = dm.smk.getProbabilities();
  var ip = dm.bmm.getProbabilities();
  var centers = dm.smk.centers;
  var resolveVal = dm.smk.lastResolveValue;

  // window: nonzero kernel is winBin ± W; cap the rows we draw for big W
  var lo = Math.max(0, winBin - W);
  var hi = Math.min(N - 1, winBin + W);
  var MAXROWS = 25, truncated = false;
  if (hi - lo + 1 > MAXROWS) {
    var half = Math.floor((MAXROWS - 1) / 2);
    lo = Math.max(0, winBin - half);
    hi = Math.min(N - 1, winBin + half);
    truncated = true;
  }
  var binW = String(hi).length;

  out.push('### 4.1 Resolution Profile — Smooth Kernel');
  out.push('');
  out.push('The market resolved at **' + resolveVal + '** → **bin ' + winBin + '**. Settlement is ' +
    'identical for both engines: a triangular kernel of width **' + W + '** pays the winning bin ' +
    '(weight 1.00) and its ' + W + ' neighbour' + (W === 1 ? '' : 's') + ' on each side, fading linearly ' +
    'to zero. What differs is _where each AMM had left its probability mass_ — i.e. how much of each ' +
    'engine\'s final belief sits under the payout kernel.');
  out.push('');

  // --- chart 1: the shared triangular kernel ---
  var k = [];
  k.push('Settlement kernel (triangular, W=' + W + ')        ● = winning bin ' + winBin);
  k.push(_repeat('─', 56));
  for (var i = lo; i <= hi; i++) {
    var marker = (i === winBin) ? '● ' : '  ';
    k.push(marker + 'bin ' + _padStart(i, binW) + '   ' +
      _padStart(kernel[i].toFixed(2), 4) + '  ' + _bar(kernel[i], 1, 24));
  }
  if (truncated) k.push('  … (kernel spans bins ' + Math.max(0, winBin - W) + '–' + Math.min(N - 1, winBin + W) + '; trimmed to ±' + Math.floor((MAXROWS - 1) / 2) + ' for display)');
  out.push('```');
  out.push.apply(out, k);
  out.push('```');
  out.push('');

  // --- chart 2: each engine's final belief under the kernel ---
  var maxP = 0;
  for (var j = lo; j <= hi; j++) { if (cp[j] > maxP) maxP = cp[j]; if (ip[j] > maxP) maxP = ip[j]; }
  function cell(p) {
    return _padStart((p * 100).toFixed(1) + '%', 6) + ' ' + _padEnd(_bar(p, maxP, 10), 10);
  }
  var preW = 2 + 4 + binW + 2; // marker + 'bin ' + number + gap
  var b = [];
  b.push(_padEnd('Bin', preW) + _padEnd(smkName, 17) + '  ' + _padEnd('BMM', 17) + '  Δ(BMM−' + smkName + ')');
  b.push(_repeat('─', preW + 17 + 2 + 17 + 2 + 11));
  for (var m = lo; m <= hi; m++) {
    var mk = (m === winBin) ? '● ' : '  ';
    var dpct = (ip[m] - cp[m]) * 100;
    var ds = (dpct >= 0 ? '+' : '−') + Math.abs(dpct).toFixed(1) + '%';
    b.push(mk + 'bin ' + _padStart(m, binW) + '  ' + cell(cp[m]) + '  ' + cell(ip[m]) + '  ' + _padStart(ds, 7));
  }
  out.push('```');
  out.push.apply(out, b);
  out.push('```');
  out.push('');

  // --- delta metrics table ---
  var cCap = 0, iCap = 0, cMean = 0, iMean = 0, cPeakBin = 0, iPeakBin = 0, cPeakP = -1, iPeakP = -1;
  for (var t = 0; t < N; t++) {
    cCap += cp[t] * kernel[t]; iCap += ip[t] * kernel[t];
    cMean += centers[t] * cp[t]; iMean += centers[t] * ip[t];
    if (cp[t] > cPeakP) { cPeakP = cp[t]; cPeakBin = t; }
    if (ip[t] > iPeakP) { iPeakP = ip[t]; iPeakBin = t; }
  }
  out.push('| Resolution metric | ' + smkName + ' | BMM | Δ (BMM−' + smkName + ') |');
  out.push('| :--- | ---: | ---: | ---: |');
  out.push('| Kernel-captured belief (Σ p·k) | ' + _sprob(cCap) + ' | ' + _sprob(iCap) + ' | ' + _ssignpct((iCap - cCap) * 100) + ' |');
  out.push('| Peak bin (distance from winner) | ' + cPeakBin + ' (' + Math.abs(cPeakBin - winBin) + ') | ' + iPeakBin + ' (' + Math.abs(iPeakBin - winBin) + ') | — |');
  out.push('| Peak probability | ' + _sprob(cPeakP) + ' | ' + _sprob(iPeakP) + ' | ' + _ssignpct((iPeakP - cPeakP) * 100) + ' |');
  out.push('| E[value] (resolve = ' + resolveVal + ') | ' + _sround(cMean, 2) + ' | ' + _sround(iMean, 2) + ' | — |');
  out.push('| \\|E[value] − resolve\\| | ' + _sround(Math.abs(cMean - resolveVal), 2) + ' | ' + _sround(Math.abs(iMean - resolveVal), 2) + ' | — |');
  out.push('');

  // --- interpretation ---
  var capWinner = cCap > iCap ? smkName : (iCap > cCap ? 'BMM' : 'a tie');
  out.push('**Reading it.** The _kernel-captured belief_ (Σ p·k) is the share of each engine\'s ' +
    'final displayed probability that falls under the payout kernel — higher means the market\'s odds ' +
    'were better aligned with where settlement actually paid. Here **' + capWinner + '** captured more (' +
    _sprob(cCap) + ' vs ' + _sprob(iCap) + '). Note the two engines mean different things by ' +
    '"probability": the SMK side shows AMM bin probabilities derived from trader holdings, while the BMM ' +
    'side shows its discretised _belief_ over the outcome — a Bayesian posterior updated by every trade ' +
    '(belief μ = ' + _sround(dm.bmm.belief.mean(), 2) + ', σ = ' + _sround(dm.bmm.belief.stddev(), 2) + '). ' +
    'This metric scores _this_ resolution, not the design in general.');
  out.push('');
  return out;
}

// ---- comparison & verdict (Section 4) ----
function _comparisonSection(dm, hist, stateActions, smkName, cMap, iMap, resolved, winBin, N, W) {
  var out = [];
  out.push('## 4. ' + smkName + ' vs BMM — Who Played Better?');
  out.push('');
  out.push('Both engines saw the **same** actions and the **same** settlement; they differ only ' +
    'in how each prices a trade. Below: the resolution profile, how they diverged action by action, ' +
    'then a three-lens verdict.');
  out.push('');

  // 4.1 resolution profile (smooth-kernel settlement + per-engine belief)
  if (resolved) out.push.apply(out, _resolutionProfileSection(dm, smkName, N, W, winBin));

  // 4.2 per-action comparison (trades only) — collapsed detail
  var trades = stateActions.filter(function (e) {
    return /Buy|Sell/.test(e.type) || e.type === 'sellAll';
  });
  if (trades.length) {
    out.push('### 4.2 Action-by-Action');
    out.push('');
    out.push.apply(out, _detailsOpen('Per-action trade comparison',
      trades.length + ' trade' + (trades.length === 1 ? '' : 's') + ' — tokens/peak per engine, who each favoured'));
    out.push('| # | Action | ' + smkName + ' tokens/out | BMM tokens/out | ' + smkName + ' peak | BMM peak | Better for trader | Better for LP |');
    out.push('| :--- | :--- | ---: | ---: | ---: | ---: | :--- | :--- |');
    var maxRows = 14;
    var shown = trades.slice(0, maxRows);
    for (var i = 0; i < shown.length; i++) {
      var e = shown[i];
      var rc = e.result ? e.result.smk : null, ri = e.result ? e.result.bmm : null;
      var cTok = _metricTokens(rc), iTok = _metricTokens(ri);
      var cPeak = rc && typeof rc.peakPayout === 'number' ? rc.peakPayout : null;
      var iPeak = ri && typeof ri.peakPayout === 'number' ? ri.peakPayout : null;
      var isBuy = /Buy/.test(e.type);
      // For a buy: more tokens / higher peak = better for trader (worse for LP).
      // For a sell: more collateral out = better for trader (worse for LP).
      var traderBetter = '—', lpBetter = '—';
      if (cPeak != null && iPeak != null && isBuy) {
        traderBetter = cPeak > iPeak ? smkName : (iPeak > cPeak ? 'BMM' : 'tie');
        lpBetter = cPeak > iPeak ? 'BMM' : (iPeak > cPeak ? smkName : 'tie');
      } else if (!isBuy && cTok.val != null && iTok.val != null) {
        traderBetter = cTok.val > iTok.val ? smkName : (iTok.val > cTok.val ? 'BMM' : 'tie');
        lpBetter = cTok.val > iTok.val ? 'BMM' : (iTok.val > cTok.val ? smkName : 'tie');
      }
      out.push('| #' + e.seq + ' | ' + _actionLabel(e) + ' | ' + cTok.txt + ' | ' + iTok.txt +
        ' | ' + (cPeak != null ? _snum(cPeak) : '—') + ' | ' + (iPeak != null ? _snum(iPeak) : '—') +
        ' | ' + traderBetter + ' | ' + lpBetter + ' |');
    }
    if (trades.length > maxRows) out.push('');
    if (trades.length > maxRows) out.push('_(' + (trades.length - maxRows) + ' further trades omitted from this table; all are covered in Section 3.)_');
    out.push('');
    out.push('Reading this: for a **buy**, the engine giving more tokens / a higher best-case peak ' +
      'payout for the same collateral is more generous to the **trader** — and therefore shifts more ' +
      'risk onto **LPs**. For a **sell**, more collateral out favours the trader. The two engines do ' +
      'NOT use directly comparable units (SMK token-counts vs BMM contract-shares), so this column ' +
      'compares relative magnitudes per-action rather than absolute. BMM\'s 4-term spread (base + ' +
      'inventory + adverse-selection + volatility) makes large trades hit a much steeper effective ' +
      'price than SMK\'s curve-only AMM, so on big buys BMM is typically harsher on the trader and ' +
      'kinder to the LP.');
    out.push.apply(out, _detailsClose());
  }

  // 4.3 aggregates
  var cAgg = _aggPnL(dm.smk.lastResolvePayouts);
  var iAgg = _aggPnL(dm.bmm.lastResolvePayouts);
  out.push('### 4.3 Aggregate Outcome');
  out.push('');
  out.push('| Aggregate | ' + smkName + ' | BMM |');
  out.push('| :--- | ---: | ---: |');
  out.push('| Total trader net P&L | ' + _ssign(cAgg.trader) + ' | ' + _ssign(iAgg.trader) + ' |');
  out.push('| Total LP net P&L | ' + _ssign(cAgg.lp) + ' | ' + _ssign(iAgg.lp) + ' |');
  out.push('| Final pool | ' + _snum(dm.smk.getPool()) + ' | ' + _snum(dm.bmm.getPool()) + ' |');
  if (resolved) {
    var rEntry = null;
    for (var ri2 = hist.length - 1; ri2 >= 0; ri2--) { if (hist[ri2].type === 'resolve') { rEntry = hist[ri2]; break; } }
    var cScale = rEntry && rEntry.result.smk ? rEntry.result.smk.claimScale : 1;
    var iScale = rEntry && rEntry.result.bmm ? rEntry.result.bmm.claimScale : 1;
    out.push('| Solvency factor | ' + _sprob(cScale) + ' | ' + _sprob(iScale) + ' |');
  }
  out.push('');

  // 4.4 three-lens verdict (rule-based)
  out.push('### 4.4 Verdict — Three Lenses');
  out.push('');

  // prediction-market lens: which displayed peak ended nearer the resolved bin
  var cd = dm._digestEngine(dm.smk), idd = dm._digestEngine(dm.bmm);
  var cDist = Math.abs(cd.peakBin - winBin), iDist = Math.abs(idd.peakBin - winBin);
  var pmWinner = resolved ? (cDist < iDist ? smkName : (iDist < cDist ? 'BMM' : 'a tie')) : 'n/a (unresolved)';
  out.push('**Prediction-market lens (calibration & responsiveness).** ' +
    (resolved
      ? ('At resolution the true outcome was bin ' + winBin + '. ' + smkName + '\'s displayed peak sat ' +
         cDist + ' bin(s) away (top ' + _sprob(cd.peakProb) + '); BMM\'s posterior peak was ' + iDist +
         ' bin(s) away (top ' + _sprob(idd.peakProb) + '). On this run, **' + pmWinner + '** tracked ' +
         'the eventual outcome more tightly. SMK\'s prices follow trader positions deterministically; BMM ' +
         'updates a Bayesian belief that incorporates both _what_ was bet and _how confidently_ — they can ' +
         'diverge significantly when trades cluster around one location.')
      : 'Market is unresolved, so calibration cannot be scored.'));
  out.push('');

  // amm-mechanics lens: pricing model + risk structure (architectural)
  var reserveCover = idd.pool > 0 && idd.reserve > 0 ? (idd.pool / idd.reserve) : Infinity;
  out.push('**AMM-mechanics lens (pricing model & risk structure).** ' +
    'These are architecturally different engines, not two variants of the same design. ' + smkName +
    ' is a **deterministic AMM**: probabilities are a closed-form function of trader holdings, and the vault ' +
    'is structurally bounded by the AMM invariant — solvency is mechanical (the claimScale caps payouts). ' +
    'BMM is a **statistical MM**: it maintains a belief p(θ), prices each trade as E_p[payoff] + a 4-term ' +
    'spread, and posts a **reserve** equal to VaR_α of post-trade liability (α = ' + (dm.bmm.cfg ? dm.bmm.cfg.reserveAlpha : 0.99) + ', ' +
    'reserve cover = ' + (isFinite(reserveCover) ? reserveCover.toFixed(2) + '×' : '∞') +
    ' here). The reserve gate, not a per-trade invariant, is BMM\'s safety mechanism. Practical consequence: ' +
    smkName + '\'s LP loss is bounded by the pool; BMM\'s can in principle exceed it if the reserve is ' +
    'mis-sized, but learns from order flow and quotes more informatively.');
  out.push('');

  // economic lens: sustainability — did LP get drained while traders profited?
  var econWinner, econWhy;
  if (iAgg.lp >= cAgg.lp && cAgg.lp < 0 && iAgg.lp >= cAgg.lp) {
    econWinner = 'BMM';
    econWhy = 'it preserved more LP capital (LP P&L ' + _ssign(iAgg.lp) + ' vs ' + _ssign(cAgg.lp) +
      ') while still settling traders, i.e. it is the more sustainable book for liquidity providers.';
  } else if (cAgg.lp > iAgg.lp) {
    econWinner = smkName;
    econWhy = 'on this particular path its LPs ended better off (LP P&L ' + _ssign(cAgg.lp) + ' vs ' +
      _ssign(iAgg.lp) + '), though that is path-dependent and not structural.';
  } else {
    econWinner = 'a near tie';
    econWhy = 'LP outcomes were close (' + smkName + ' ' + _ssign(cAgg.lp) + ' vs BMM ' + _ssign(iAgg.lp) + ').';
  }
  out.push('**Economic lens (sustainability & value distribution).** Across the whole run, ' +
    smkName + ' delivered traders ' + _ssign(cAgg.trader) + ' and LPs ' + _ssign(cAgg.lp) + '; ' +
    'BMM delivered traders ' + _ssign(iAgg.trader) + ' and LPs ' + _ssign(iAgg.lp) + '. ' +
    'On this metric **' + econWinner + '** comes out ahead — ' + econWhy);
  out.push('');

  // overall
  var overall;
  if (econWinner === smkName && pmWinner === smkName) overall = smkName;
  else if (econWinner === 'BMM' && pmWinner === 'BMM') overall = 'BMM';
  else overall = 'a split decision';
  out.push('### 4.5 Overall');
  out.push('');
  out.push('> **' + overall + '** wins this run. ' +
    (overall === smkName
      ? (smkName + ' both tracked the outcome and treated LPs at least as well, while pricing trades efficiently.')
      : overall === 'BMM'
        ? ('BMM matched or beat ' + smkName + ' on both calibration and LP P&L, validating the value of belief-' +
           'learning + reserve-gated solvency for this market\'s order flow.')
        : (smkName + ' and BMM scored differently on calibration vs sustainability — the right engine depends on ' +
           'whether the deployment prioritises capital efficiency for traders (' + smkName + ') or informative ' +
           'pricing with sized reserves (BMM).')));
  out.push('');
  return out;
}

function _metricTokens(res) {
  if (!res) return { val: null, txt: '—' };
  if (typeof res.totalTokens === 'number') return { val: res.totalTokens, txt: '+' + _snum(res.totalTokens) };
  if (typeof res.tokensOut === 'number') return { val: res.tokensOut, txt: '+' + _snum(res.tokensOut) };
  if (typeof res.collateralOut === 'number') return { val: res.collateralOut, txt: '+' + _snum(res.collateralOut) + ' coll' };
  if (typeof res.totalSold === 'number') return { val: res.totalSold, txt: '−' + _snum(res.totalSold) };
  if (typeof res.tokensReturned === 'number') return { val: res.tokensReturned, txt: '−' + _snum(res.tokensReturned) };
  return { val: null, txt: '—' };
}

function _aggPnL(payouts) {
  var t = 0, l = 0;
  if (payouts) for (var i = 0; i < payouts.length; i++) {
    if (payouts[i].type === 'Trader') t += payouts[i].netPnL; else l += payouts[i].netPnL;
  }
  return { trader: t, lp: l };
}

// ============================================================
// 3. UI GLUE
// ============================================================
function showStoryButton() {
  var card = document.getElementById('storyGenerateCard');
  if (card) card.style.display = '';
}

var _lastStoryMarkdown = '';
var _storySignature = null; // resolution state the current story was built from

// A fingerprint of what the story depends on after resolution. Post-resolution
// the only thing that can change is the resolve value (trades are rejected once
// resolved), so the winning bin / resolve value fully captures staleness.
function _currentStorySignature() {
  if (typeof dualMarket === 'undefined' || !dualMarket || !dualMarket.initialized) return null;
  return dualMarket.history.length + '|' + dualMarket.smk.lastResolveValue + '|' + dualMarket.smk.winningBin;
}

// Toggle the "outdated" badge: shown when a story exists but the market has been
// re-resolved since it was generated.
function refreshStoryOutdated() {
  var badge = document.getElementById('storyOutdatedBadge');
  if (!badge) return;
  var card = document.getElementById('storyCard');
  var visible = card && card.style.display !== 'none';
  var stale = visible && _lastStoryMarkdown && _storySignature !== null &&
    _storySignature !== _currentStorySignature();
  badge.style.display = stale ? '' : 'none';
}

// Clear story state on a new market / load so a stale report can't leak across.
function resetStoryState() {
  _lastStoryMarkdown = '';
  _storySignature = null;
  var badge = document.getElementById('storyOutdatedBadge');
  if (badge) badge.style.display = 'none';
}

function generateStoryReport() {
  if (typeof dualMarket === 'undefined' || !dualMarket || !dualMarket.initialized) {
    return showToast('Create and resolve a market first', 'error');
  }
  if (!dualMarket.smk.resolved) {
    return showToast('Resolve the market before generating its story', 'error');
  }
  try {
    _lastStoryMarkdown = buildStoryMarkdown(dualMarket);
    _storySignature = _currentStorySignature();
    var preview = document.getElementById('storyPreview');
    preview.innerHTML = renderMarkdown(_lastStoryMarkdown);
    document.getElementById('storyCard').style.display = '';
    refreshStoryOutdated(); // freshly generated -> hides the badge
    document.getElementById('storyCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
    showToast('Story generated (' + dualMarket.history.length + ' actions)', 'info');
  } catch (e) {
    showToast('Story generation failed: ' + e.message, 'error');
    if (typeof console !== 'undefined') console.error(e);
  }
}

function _storyFilename() {
  var nm = _smkName(dualMarket).toLowerCase();
  var n = dualMarket.smk.N;
  return 'market-story-' + nm + '-vs-l2-' + n + 'bins.md';
}

function saveStoryReport() {
  if (!_lastStoryMarkdown) return showToast('Generate the story first', 'error');
  var filename = _storyFilename();
  var content = _lastStoryMarkdown;

  // Preferred: native "Save As" dialog (Chromium). Lets the user pick a location.
  if (typeof window !== 'undefined' && window.showSaveFilePicker) {
    window.showSaveFilePicker({
      suggestedName: filename,
      types: [{ description: 'Markdown', accept: { 'text/markdown': ['.md'] } }],
    }).then(function (handle) {
      return handle.createWritable().then(function (w) {
        return w.write(content).then(function () { return w.close(); });
      });
    }).then(function () {
      showToast('Story saved', 'info');
    }).catch(function (e) {
      if (e && e.name === 'AbortError') return; // user cancelled
      _downloadFallback(filename, content);
    });
    return;
  }
  _downloadFallback(filename, content);
}

function _downloadFallback(filename, content) {
  try {
    var blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    showToast('Story downloaded', 'info');
  } catch (e) {
    showToast('Save failed: ' + e.message, 'error');
  }
}

// Export for headless tests (no-op in browser).
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { renderMarkdown: renderMarkdown, buildStoryMarkdown: buildStoryMarkdown, escapeHtml: escapeHtml };
}
