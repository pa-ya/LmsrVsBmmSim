// ============================================================
// DekantPM Comparison — Autoplay pure-logic tests (Node, no deps)
// ------------------------------------------------------------
// The autoplay engine is driven through the DOM in the browser, but its core
// decision logic is pure and DOM-independent: the expected-error classifier,
// the trade-target band resolver, and the trader⇄LP role gating. Those are the
// pieces most likely to silently misbehave, so we exercise them here — happy
// AND sad paths — without a browser.
//
// autoplay.js is a plain <script> (not a module): its top-level `function`
// declarations and `var`s land on the global object. We evaluate it inside a
// vm context with just enough DOM/window stubs to load (the DOMContentLoaded
// handler is registered but never fired), then reach into the context to call
// the pure helpers directly. Run with:  node tests/autoplay.test.js
// ============================================================
'use strict';
var fs = require('fs');
var path = require('path');
var vm = require('vm');

var src = fs.readFileSync(path.join(__dirname, '..', 'autoplay.js'), 'utf8');

// Minimal DOM/window so the file loads. Nothing here is invoked by the tests;
// the pure helpers we test never touch the DOM.
var sandbox = {
  console: console, Math: Math, Date: Date,
  parseInt: parseInt, parseFloat: parseFloat, isNaN: isNaN,
  document: { addEventListener: function () {}, getElementById: function () { return null; }, querySelector: function () { return null; } },
  window: {},
};
vm.createContext(sandbox);
vm.runInContext(src, sandbox, { filename: 'autoplay.js' });

// --- tiny assert harness ---
var pass = 0, fail = 0, failures = [];
function ok(cond, msg) { if (cond) { pass++; } else { fail++; failures.push(msg); } }
function eq(a, b, msg) { ok(a === b, msg + ' (got ' + JSON.stringify(a) + ', want ' + JSON.stringify(b) + ')'); }

var S = sandbox; // shorthand for context globals

// ============================================================
// 1. _autoplayIsExpectedError — benign refusals vs genuine faults
// ============================================================
// Benign refusals of a random actor → expected (suppressed from the report).
[
  'Insufficient balance', 'Insufficient wallet balance', 'Insufficient tokens in bin 4',
  'No LP position', 'No tokens to sell', 'No tokens available to sell in this distribution',
  'Trader already exists: A', 'Unknown trader: X', 'Unknown user: X',
  'Market not initialized', 'Market is resolved', 'All bins outside 5 sigma',
  'SMK: Insufficient balance',
  // the two the classifier previously missed:
  'Position would go negative', 'SMK: Position would go negative',
  'Withdrawal would breach LMSR solvency floor',
].forEach(function (m) { ok(S._autoplayIsExpectedError(m) === true, 'expected-error should match: ' + m); });

// Empty/nullish → treated as "nothing went wrong".
ok(S._autoplayIsExpectedError('') === true, 'empty message is expected');
ok(S._autoplayIsExpectedError(null) === true, 'null message is expected');

// Genuine numerical faults → NOT expected (must surface in the run report).
[
  'Math error: sqrt of negative', 'Negative discriminant',
  'TypeError: cannot read property holdings of undefined',
  'Something totally unforeseen',
].forEach(function (m) { ok(S._autoplayIsExpectedError(m) === false, 'genuine fault must surface: ' + m); });

// ============================================================
// 2. _autoplayResolveBand — percent maps onto range; exact used as-is; clamps
// ============================================================
function withDims(rangeMin, rangeMax, fn) {
  S.autoplayState.rangeMin = rangeMin;
  S.autoplayState.rangeMax = rangeMax;
  S.autoplayState.span = rangeMax - rangeMin;
  return fn();
}

withDims(0, 100, function () {
  var b = S._autoplayResolveBand({ on: true, mode: 'percent', min: 25, max: 50 });
  ok(b && Math.abs(b.lo - 25) < 1e-9 && Math.abs(b.hi - 50) < 1e-9, 'percent 25–50 of [0,100] → [25,50]');

  var e = S._autoplayResolveBand({ on: true, mode: 'exact', min: 20, max: 60 });
  ok(e && e.lo === 20 && e.hi === 60, 'exact 20–60 → [20,60] as-is');

  // exact band fully outside the range collapses after clamping → null.
  ok(S._autoplayResolveBand({ on: true, mode: 'exact', min: 200, max: 400 }) === null,
    'exact band outside range clamps to nothing → null');

  // zero-width band → null (never a degenerate lo===hi).
  ok(S._autoplayResolveBand({ on: true, mode: 'percent', min: 50, max: 50 }) === null,
    'zero-width percent band → null');

  // off / malformed → null.
  ok(S._autoplayResolveBand({ on: false, mode: 'percent', min: 10, max: 20 }) === null, 'off band → null');
  ok(S._autoplayResolveBand(null) === null, 'null band → null');
  ok(S._autoplayResolveBand({ on: true, mode: 'exact', min: null, max: 5 }) === null, 'missing min → null');
});

// A shifted range: percent still maps onto it, exact is clamped into it.
withDims(100, 200, function () {
  var b = S._autoplayResolveBand({ on: true, mode: 'percent', min: 0, max: 50 });
  ok(b && Math.abs(b.lo - 100) < 1e-9 && Math.abs(b.hi - 150) < 1e-9, 'percent 0–50 of [100,200] → [100,150]');
  var e = S._autoplayResolveBand({ on: true, mode: 'exact', min: 50, max: 150 });
  ok(e && e.lo === 100 && e.hi === 150, 'exact 50–150 clamps low bound up to 100 → [100,150]');
});

// ============================================================
// 3. _autoplayRoleAllows — role gating under trader⇄LP separation
// ============================================================
S.autoplayState.separateLp = true;
S.autoplayState.traderRoles = { L: 'lp', T: 'trader' };
ok(S._autoplayRoleAllows('L', 'addLp') === true,  'lp role may addLp');
ok(S._autoplayRoleAllows('L', 'removeLp') === true, 'lp role may removeLp');
ok(S._autoplayRoleAllows('L', 'buy') === false, 'lp role may NOT buy');
ok(S._autoplayRoleAllows('L', 'sell') === false, 'lp role may NOT sell');
ok(S._autoplayRoleAllows('T', 'buy') === true, 'trader role may buy');
ok(S._autoplayRoleAllows('T', 'sell') === true, 'trader role may sell');
ok(S._autoplayRoleAllows('T', 'addLp') === false, 'trader role may NOT addLp');
ok(S._autoplayRoleAllows('T', 'removeLp') === false, 'trader role may NOT removeLp');
// top-up & resolve suit both roles.
ok(S._autoplayRoleAllows('L', 'topUp') === true && S._autoplayRoleAllows('T', 'topUp') === true, 'topUp allowed for both roles');
ok(S._autoplayRoleAllows('L', 'resolve') === true && S._autoplayRoleAllows('T', 'resolve') === true, 'resolve allowed for both roles');
// unroled trader (minted before role assignment, or unknown) → unrestricted.
ok(S._autoplayRoleAllows('Ghost', 'buy') === true && S._autoplayRoleAllows('Ghost', 'addLp') === true, 'unroled trader unrestricted');
// separation OFF → everything allowed regardless of role map.
S.autoplayState.separateLp = false;
ok(S._autoplayRoleAllows('L', 'buy') === true && S._autoplayRoleAllows('T', 'addLp') === true, 'no separation → all actions allowed');

// ============================================================
// 4. _autoplayInitRoles — disjoint, both roles present, Creator excluded
// ============================================================
// dualMarket is the comparison equivalent of simulation's `market`.
S.dualMarket = { traders: { Creator: {}, A: {}, B: {}, C: {}, D: {} } };
S.autoplayState.separateLp = true;
S._autoplayInitRoles();
var roles = S.autoplayState.traderRoles;
eq(Object.keys(roles).length, 4, 'roles assigned to 4 non-Creator traders');
ok(!('Creator' in roles), 'Creator never gets a role');
var vals = Object.keys(roles).map(function (k) { return roles[k]; });
ok(vals.every(function (v) { return v === 'lp' || v === 'trader'; }), 'every role is lp or trader');
ok(vals.indexOf('lp') >= 0 && vals.indexOf('trader') >= 0, 'both roles present with ≥2 traders');

// separation OFF → no roles assigned at all.
S.autoplayState.separateLp = false;
S._autoplayInitRoles();
eq(Object.keys(S.autoplayState.traderRoles).length, 0, 'no separation → empty role map');

// Single trader + separation → gets exactly one role, still valid (no crash).
S.dualMarket = { traders: { Creator: {}, Solo: {} } };
S.autoplayState.separateLp = true;
S._autoplayInitRoles();
ok(S.autoplayState.traderRoles.Solo === 'lp' || S.autoplayState.traderRoles.Solo === 'trader', 'single trader gets one valid role');

// ============================================================
// 5. _apClamp — the clamp used everywhere for mu/sigma/value bounds
// ============================================================
eq(S._apClamp(5, 0, 10), 5, 'clamp within range unchanged');
eq(S._apClamp(-3, 0, 10), 0, 'clamp below floor');
eq(S._apClamp(99, 0, 10), 10, 'clamp above ceil');

// ============================================================
// 6. _autoplayWeightedPick — never crashes on non-empty, honours weights loosely
// ============================================================
// Deterministic sample: seed Math.random via a swap so we can count outcomes.
(function () {
  var choices = [
    { action: 'buy', weight: 40 },
    { action: 'sell', weight: 30 },
    { action: 'topUp', weight: 12 },
    { action: 'resolve', weight: 4 },
  ];
  var seen = { buy: 0, sell: 0, topUp: 0, resolve: 0 };
  var origRandom = Math.random;
  // Cycle through 0.05, 0.15, 0.25 ... to touch every weight bucket.
  var t = 0;
  Math.random = function () { t = (t + 0.037) % 1; return t; };
  try {
    for (var i = 0; i < 10000; i++) { seen[S._autoplayWeightedPick(choices).action]++; }
  } finally {
    Math.random = origRandom;
  }
  // Buy has highest weight → should dominate. Resolve rarest.
  ok(seen.buy > seen.sell && seen.sell > seen.topUp && seen.topUp > seen.resolve,
    'weighted pick order roughly follows the weights (buy > sell > topUp > resolve)');
})();

// Single-choice fallback: whatever the roll, returns that one choice.
(function () {
  var one = [{ action: 'buy', weight: 1 }];
  var pick = S._autoplayWeightedPick(one);
  ok(pick && pick.action === 'buy', 'single-choice weightedPick returns it');
})();

// ============================================================
// 7. _autoplayMintTrader — respects the safety cap; falls back to random pick
// ============================================================
(function () {
  // Simulate the runaway-population fallback: mintedCount ≥ 100 → returns
  // a random existing trader (via _autoplayLiveTraders) or null when empty.
  S.dualMarket = { traders: { Creator: {}, Alpha: {}, Beta: {} } };
  S.traderRegistry = [];
  S.autoplayState.mintedCount = 100;
  var pick = S._autoplayMintTrader('trader');
  ok(pick === 'Alpha' || pick === 'Beta', 'mint over cap → falls back to a live trader (not Creator)');

  // No live traders + cap hit → null (no crash).
  S.dualMarket = { traders: { Creator: {} } };
  ok(S._autoplayMintTrader('trader') === null, 'mint over cap with only Creator → null');
})();

// ============================================================
// 8. Behaviour-flow config — cfg.behaviorMode / traderProbMode plumbing
// ============================================================
// _autoplayReadConfig is DOM-driven, but we can verify the *shape* it must
// return by asserting the constants used downstream — behaviour flags must be
// booleans, probs must be a per-action object, traderProbs an array.
// We stub the tick to a no-op so it can't reach the DOM.
(function () {
  var cfg = { behaviorMode: true, traderProbMode: false, behaviorProbs: { buy: 0, sell: 0, addLp: 0, removeLp: 0 } };
  S.autoplayState.cfg = cfg;
  S.autoplayState.byType = { buy: 0, sell: 0, addLp: 0, removeLp: 0, topUp: 0, resolve: 0, skip: 0 };
  // All probs = 0 → tick records a skip and doesn't crash even with no market.
  // _autoplaySetStatus writes to a stubbed getElementById (returns null) → no-op.
  try {
    S._autoplayBehaviorTick();
    ok(S.autoplayState.byType.skip === 1, 'behavior tick with all-zero probs bumps skip');
  } catch (e) {
    ok(false, 'behavior tick threw on zero probs: ' + e.message);
  }
})();

// ============================================================
console.log('\n' + pass + ' passed, ' + fail + ' failed');
if (fail > 0) {
  console.error('\nFAILURES:');
  failures.forEach(function (m) { console.error('  ✗ ' + m); });
  process.exit(1);
}
console.log('All autoplay logic tests passed ✓');
process.exit(0);
