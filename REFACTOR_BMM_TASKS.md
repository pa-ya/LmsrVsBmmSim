# Refactor — BMM vs Smooth-Kernel Comparison

> **Goal:** Replace the existing L2-norm-vs-LMSR comparison with a **BMM vs
> smooth-kernel AMM** comparison, where the user picks **one** of L2-norm /
> LMSR / LS-LMSR as the smooth-kernel leg and the **BMM (Bayesian Market
> Maker)** is always the other leg. All existing features (Setup → Trading →
> Liquidity → Resolve → Stories) must keep working, with each market handling
> its own logic and the user seeing the side-by-side results.

---

## Architectural decisions

### Pairing

| Slot | Engine |
|------|--------|
| **Left column** (the existing "LMSR slot") | **Smooth-kernel AMM** — one of `L2` / `LMSR` / `LS-LMSR`, picked at Setup. |
| **Right column** (the existing "L2 slot") | **BMM** — Bayesian Market Maker over `Gen·exact` belief. |

Rationale: lift-and-shift. Existing engine objects on left/right are already
swappable; renaming `.lmsr → .smk` and `.l2 → .bmm` aligns names with the new
semantics and keeps the orchestrator's structure intact.

### BMM scope

- **Contracts**: only `GAUSSIAN` (center `c`, width `w`). The user inputs are
  `(μ, σ, amount)` — the same triple the existing distribution-trade UI uses
  — and we map `c = μ`, `w = σ`. Linear/Call/Put/Spread/etc. are out of scope
  for the comparison (rationale: keeps the trade-input symmetric with the
  bin-AMM distribution buy).
- **Belief**: `Gen·exact` — the max-entropy `exp(−poly)` family with shape
  `[λ₂, λ₃, λ₄]` (default Gaussian `[1, 0, 0]`). Bayesian update uses the
  fixed-shape, precision-weighted path (the shipped `bayesUpdateGenExact`)
  — λ's are frozen post-init.
- **Reserve**: seeded Monte-Carlo VaR_α(L(θ)). Default α = 0.99, samples = 5000
  (smaller than the production 50k for browser interactivity).
- **LP**: cash-pool with NAV-per-share. `NAV = mmCash − E[L(θ)] +
  accumulatedLpFees`. Adds/removes are at the current share price.
- **Stretch**: `Gen·basis` (mixture) as a switchable belief kind. **Deferred to
  Phase 9** — implement only if Phases 1–8 land cleanly.

### Inputs at Setup

- **Common to both**: outcome range `[rangeMin, rangeMax]`, initial liquidity,
  trade fee bps, LP fee share %, redemption fee bps.
- **Smooth-kernel-only**: `N` bins, kernel width `W`, smooth-kernel variant
  (L2 / LMSR / LS-LMSR), LS-LMSR sensitivity.
- **BMM-only**: belief `μ₀`, belief `σ₀`, shape `[λ₂, λ₃, λ₄]` (hidden under
  *Advanced*, defaults Gaussian), engine params `s₀, γ, λ, η, qMax, qThreshold,
  σ_min ratio, σ_eps ratio, reserveAlpha` (all hidden under *Advanced*, with
  the `continues-bmm` `DEFAULT_PARAMS` as defaults).

The outcome range carries different meaning per engine:
- Smooth-kernel: the bin grid `[rangeMin, rangeMax]` split into `N` bins.
- BMM: the **display / resolve window** for the belief and the slider bounds.
  The belief lives on ℝ but is drawn over `[rangeMin, rangeMax]`.

`μ₀` and `σ₀` are validated against the range (warn if `μ₀ ± 3σ₀` extends past
the range — the user can override).

### Trade input

`(μ, σ, amount)` is the single unified trade input.

- **Smooth-kernel**: `distributionBuy(μ, σ, amount)` — Gaussian-weighted token
  allocation across bins. Unchanged from today.
- **BMM**: build a `GAUSSIAN(c=μ, w=σ)` contract spec, then solve for `q` such
  that `(fair(q) + spread(q)) · q == net_amount` (binary search; fair is
  q-independent, spread depends on `q` via inventory + adverse-selection).
- **Sell**: mirror — BMM `distributionSell` solves for `−q` such that the
  trader's collateral-out matches, bounded by the trader's open `mmShort` in
  this contract.

This collateral-driven path keeps the trade UI semantically identical
("spend $X around μ ± σ") despite the two engines pricing it differently.

### LP input

- Add liquidity: `amount` of cash. Smooth-kernel and BMM both grow their pool
  by `amount`; each engine computes `sharesReceived = totalShares · amount /
  pool_before` (BMM uses `NAV` as the pool denominator, so adds are at NAV-
  price; matches the existing engines' invariant that fresh deposits don't
  dilute prior LP equity).
- Remove liquidity: `amount` of cash out. Identical in shape; BMM enforces a
  minimum-cash floor (post-remove `mmCash ≥ requiredReserve`) and rejects
  larger removes.

### Resolution

- Smooth-kernel: existing kernel + claimScale path.
- BMM: at `θ*`, each lot pays `q · payoff(spec, θ*)`. For a GAUSSIAN contract,
  `payoff = exp(−(θ*−c)²/(2w²))` ∈ [0, 1]. Per-trader payout = `Σ_lots q ·
  payoff`. LP residual = `mmCash − Σ trader payouts` (BMM cash-out is
  unscaled — the reserve gate is the solvency mechanism, not a post-hoc
  scale).
- Both engines apply `redemptionFeeBps` to gross payout identically.

### Charts

- Split mode (both engines side-by-side):
  - Smooth-kernel: bin probabilities (bar/line over bins) + position overlay
    + preview overlay. Existing chart.
  - BMM: belief PDF curve over `[rangeMin, rangeMax]` + lot-bump overlays
    (per trader: stacked `q · payoff_GAUSSIAN(c, w, ·)` curves) + preview
    overlay (the prospective bump).
- Combined mode: both engines share an x-axis (outcome value), and both
  curves render as **densities** so they're directly comparable:
  - Bin density = `p_i / binWidth` (piecewise constant, drawn as steps).
  - BMM density = `belief.pdf(θ)` (smooth curve).

### Stats panel

Common metrics (shown for both engines):
- Pool / vault (smooth-kernel `k` or LMSR `C`; BMM `mmCash`).
- Total holdings (smooth-kernel: Σ token counts; BMM: Σ |mmShort|).
- Expected payout, peak payout, unrealized PnL, pnlPct.
- Wallet, totalSpent, totalReceived.

Engine-specific metrics:
- Smooth-kernel only: `claimScale`, per-bin peak bin, kernel-width.
- BMM only: belief μ, belief σ, expected liability, reserve, NAV per LP share,
  reserve coverage ratio `mmCash / reserve`.

The combined-mode table shows the common metrics with a Δ column, plus an
"engine-specific" subtable below.

### Stories

The Markdown report (`story.js`) extends to narrate the BMM engine alongside
the smooth-kernel engine. Per-action narration calls out the action's effect
on each engine's own state (bin probabilities shift vs belief μ/σ shift; pool
delta vs MM cash + reserve delta). Resolution profile shows the smooth-kernel
triangular kernel for the SMK engine and the belief-PDF-vs-payoff overlay for
BMM.

---

## File layout

New files under `engines/bmm/`:

```
engines/
├── core.js          # existing (SmoothKernel mixin, lmsr/l2 helpers, globalTraders)
├── l2.js            # existing
├── lmsr.js          # existing
├── dual.js          # refactored
└── bmm/
    ├── numerics.js  # phi, Phi, erfc, normInv, Rng (mulberry32)
    ├── gen-exact.js # GenExactBelief class (Simpson over [-7, 7])
    ├── pricing.js   # priceGaussianPayoff, expectGaussianBump, price()
    ├── signal.js    # extractSignal (GAUSSIAN case)
    ├── bayes.js     # bayesUpdateGenExact (fixed-shape, precision-weighted)
    ├── spread.js    # computeSpread (base + inventory + adverse + vol)
    ├── solvency.js  # liability, expectedLiability, requiredReserve (MC)
    ├── config.js    # DEFAULT_PARAMS + makeEngineConfig
    └── bmm.js       # BmmMarket engine class (dual-engine interface)
```

Style: vanilla ES5, `'use strict'`, single global scope (matches existing
`engines/*.js` files). Each file exposes globals on `window` (or implicit
globals at module level since there's no module system).

Script order in `index.html` and `test-engines.html`:
```
engines/core.js
engines/l2.js
engines/lmsr.js
engines/bmm/numerics.js
engines/bmm/gen-exact.js
engines/bmm/config.js
engines/bmm/pricing.js
engines/bmm/signal.js
engines/bmm/bayes.js
engines/bmm/spread.js
engines/bmm/solvency.js
engines/bmm/bmm.js
engines/dual.js
comparison.js
story.js
ui.js
setup.js
trading.js
liquidity.js
resolve.js
```

---

## Phases

### Phase 0 — TASKS file, decisions frozen (this document)

- [x] Write this file.

### Phase 1 — BMM math core (vanilla JS port)

Port the relevant `continues-bmm/packages/core/src/*.ts` modules to vanilla
JS under `engines/bmm/`. **GAUSSIAN-only.** Skip CALL/PUT/SPREAD/BINARY/
LINEAR pricing/signal paths (out of scope for the comparison).

- [ ] **P1-1** `engines/bmm/numerics.js` — `phi`, `Phi`, `erfc` (continued
      fraction + series), `normInv` (Acklam + Halley), `Rng` (mulberry32 +
      `next()` / `nextOpen()` / `nextNormal()`).
- [ ] **P1-2** `engines/bmm/gen-exact.js` — `GenExactBelief(mu, sigma,
      lambdas)` with cached Simpson grid (N=2000 over [−7, 7]), `mean`,
      `variance`, `stddev`, `pdf`, `cdf`, `quantile`, `sample`. λ₆ stabiliser
      `0.004 + 0.06·max(0, −λ₄) + 0.03·|λ₃|`.
- [ ] **P1-3** `engines/bmm/config.js` — `BMM_DEFAULT_PARAMS` (mirror of the
      shipped TS defaults: s₀=0.01, γ=5e-4, λ=0.5, η=0.05, α=1, β=1,
      qMax=500, qThreshold=10, σ_min ratio=0.1, σ_eps ratio=1.0,
      reserveAlpha=0.99); `makeBmmEngineConfig(mu0, sigma0, overrides)`.
- [ ] **P1-4** `engines/bmm/pricing.js` — `priceGaussianPayoff(c, w, mu,
      sigma2)` closed form for Gaussian belief; `expectGaussianBump(belief, c,
      bw)` bell-aware Simpson for Gen·exact; `price(spec, belief)` dispatcher
      (GAUSSIAN routes by belief kind).
- [ ] **P1-5** `engines/bmm/signal.js` — `extractSignal(spec, q, belief,
      cfg)` for GAUSSIAN: `pointBet` toward `c` on buy, away on sell;
      `intensity = min(1, |q|/qMax)`; `weight = intensity · (1 − exp(−|q|/
      qThreshold))`.
- [ ] **P1-6** `engines/bmm/bayes.js` — `bayesUpdateGenExact(belief, signal,
      weight, cfg)`: fixed-shape precision-weighted variance-domain update.
      Floor `σ² ≥ σ_min²`.
- [ ] **P1-7** `engines/bmm/spread.js` — `computeSpread(spec, q, mmShort,
      belief, cfg)` returning `{base, inventory, adverseSelection,
      volatility, total, fair}`. Use `dPriceDMu` for GAUSSIAN (closed form
      under Gaussian belief; central-difference for Gen·exact, per `pricing.ts`).
- [ ] **P1-8** `engines/bmm/solvency.js` — `liability(book, theta)`,
      `expectedLiability(book, belief)`, `requiredReserve(book, belief,
      opts)` with seeded MC (default 5000 samples, α=0.99).

Each file is independently testable; smoke tests added in `test-engines.html`
in Phase 9.

### Phase 2 — BmmMarket engine class

Wire the math layer into `engines/bmm/bmm.js` exposing the **same surface as
`L2Market` / `LmsrMarket`** so `DualMarket` doesn't care which engine it's
calling.

Interface to implement:
- [ ] **P2-1** Constructor: `BmmMarket(N, rangeMin, rangeMax, liquidity,
      fees)` where `fees` carries `tradeFeeBps`, `lpFeeSharePct`,
      `redemptionFeeBps`, `bmmMu0`, `bmmSigma0`, `bmmLambdas`,
      `bmmCfgOverrides`. `N` becomes the **density-grid resolution** for
      charting (separate concept from bin count).
- [ ] **P2-2** `getPool()` → `mmCash`.
- [ ] **P2-3** `getProbabilities()` → density samples on the N-point grid
      (PDF · binWidth gives the bin-probability analogue; SmoothKernel methods
      that consume this from the mixin should be overridden or not applied —
      see below).
- [ ] **P2-4** `getDensity(grid)` → array of `belief.pdf(x)` at each grid x.
- [ ] **P2-5** `getLabels()` — outcome-value labels, mirroring smooth-kernel.
- [ ] **P2-6** `distributionBuy(traderName, mu, sigma, grossCollateral)`:
      - Fee split (`tradeFeeBps`, `lpFeeSharePct`) on gross.
      - Solve for `q > 0` such that `(price + spread) · q == net` via
        bisection on `q ∈ (0, qMax · K]` where K is an upper-bound multiplier.
      - Update `mmCash += net`, `mmShort[key] += q`, accumulate trader's lot,
        `accumulatedLpFees += lpFee`.
      - Call `extractSignal` then `bayesUpdateGenExact` to learn from the
        trade.
- [ ] **P2-7** `distributionSell(traderName, mu, sigma, q_or_amount)`:
      Mirror of buy. Trader can only sell up to their `mmShort` in the
      matching contract key. Solve for collateral-out then apply.
- [ ] **P2-8** `_sellShares(shares)` — sellAll helper. BMM has no per-bin
      shares; instead iterate the trader's lots, compute liquidation
      collateral, and refund. (Smooth-kernel SmoothKernel mixin `sellAll`
      won't fit; override `sellAll` directly on `BmmMarket.prototype`.)
- [ ] **P2-9** `addLiquidity(lpName, amount)`:
      - `pool = NAV = mmCash − E[L(θ)] + accumulatedLpFees`.
      - `newShares = totalLpShares · amount / pool` (or `amount` at genesis).
      - `mmCash += amount`. Track `lp.deposited`.
- [ ] **P2-10** `removeLiquidity(lpName, amount)`:
      - Reject if `mmCash − amount < requiredReserve(book, belief)`.
      - Burn shares proportionally; reduce `mmCash`.
- [ ] **P2-11** `previewAddLiquidity`, `previewRemoveLiquidity`,
      `previewDistributionBuy` — non-mutating analogues.
- [ ] **P2-12** `resolve(value)`:
      - For each trader, `payout = Σ_lots q · payoff(spec, value)`.
      - Apply `redemptionFeeBps` to gross. LP residual = `mmCash − Σ gross
        payouts`. LP receives residual + `accumulatedLpFees` proportional to
        shares + their share of redemption fees.
      - Mirror the smooth-kernel `payouts` shape so the resolve tab table
        renders both side by side.
- [ ] **P2-13** `getTraderPortfolio(name, solvencyAware)`:
      - `totalHoldings` = Σ |q| across lots (display-friendly "shares" count).
      - `expectedPayout` = `Σ_lots q · price(spec, belief) − fee`.
      - `peakPayout` = `Σ_lots |q|` (GAUSSIAN payoff ≤ 1 ⇒ best case = q at
        θ = c). With `solvencyAware=true`, cap by reserve coverage.
      - Standard `unrealizedPnL`, `pnlPct`.
- [ ] **P2-14** `getLpPortfolio(name)` and `getAllLpPortfolio()`:
      - `currentValue = (NAV / totalShares) · lp.shares`.
      - `payoutPerOutcome[i]` = LP's portion of `mmCash − Σ payouts(grid[i])`.
- [ ] **P2-15** `getTraderPayoutPerOutcome(name)` — analogue used by the
      resolve "what-if" curve.
- [ ] **P2-16** `getState()` / `loadState(s)` — serialize `mmCash`, `lots`,
      `belief.serialize()`, `lpProviders`, `accumulatedLpFees`, etc.
- [ ] **P2-17** `ensureTrader(name)` — initialise empty lots vector + spent/
      received counters.

Note: the existing `SmoothKernel` mixin is **not** applied to BMM. BMM has
its own settlement/portfolio/LP-payout math. We DO keep the same method names
so DualMarket's dispatch is uniform.

### Phase 3 — DualMarket refactor

- [ ] **P3-1** Rename `this.lmsr → this.smk`, `this.l2 → this.bmm` everywhere
      in `engines/dual.js`. Update `_dualTrade`, `_setWallets`, `_saveWallet`,
      `_digestEngine`, `verifySync`, `getPortfolios`, `getLpPortfolios`,
      `addLiquidity`, `removeLiquidity`, `resolve`.
- [ ] **P3-2** `init(N, rangeMin, rangeMax, liquidity, fees, kernelWidth,
      smkVariant, bmmParams)`:
      - `smkVariant`: `'l2' | 'lmsr' | 'lslmsr'` (no LS variant on `l2`).
      - Instantiate the chosen smooth-kernel engine.
      - Instantiate `BmmMarket` with the BMM params block.
- [ ] **P3-3** Wallet keys: rename trader fields `lmsrWallet → smkWallet`,
      `l2Wallet → bmmWallet`.
- [ ] **P3-4** `_digestEngine` — add a discriminator (`engine: 'smk' |
      'bmm'`). For BMM the digest carries `mmCash, beliefMu, beliefSigma,
      expectedLiability, reserve, lpShares, lpFees`.
- [ ] **P3-5** Serialize/load (`serialize`, `loadFromSave`) handles the new
      shape and the `smkVariant` discriminator.
- [ ] **P3-6** Discrete-trade methods (`discreteBuy`, `discreteSell`) call
      smooth-kernel only; BMM-side returns `{ skipped: 'bmm has no discrete
      trade — use distribution' }` so the orchestrator response is
      explicit.

### Phase 4 — Setup tab + index.html + formula banner

- [ ] **P4-1** `index.html`: setup form gets a top-level "Smooth-kernel
      variant" radio (L2 / LMSR / LS-LMSR) — replaces the existing
      LMSR-variant control's role.
- [ ] **P4-2** Setup form gets a "BMM parameters" fieldset:
      `μ₀`, `σ₀`, shape `[λ₂, λ₃, λ₄]`, advanced engine params
      (collapsed by default).
- [ ] **P4-3** Setup form keeps common params (range, liquidity, kernel
      width, fees, bin count `N`).
- [ ] **P4-4** Formula banner shows the two paired engines:
      `Smooth-Kernel (L2/LMSR/LS-LMSR): payout = Σ holdings_i · K(i, win, W)
      · s` vs `BMM (Gen·exact): payout = Σ q · exp(−(θ−c)²/(2w²))`.
- [ ] **P4-5** Setup logic (`setup.js`): wire the new fields, validation
      (`μ₀ ± 3σ₀ ⊂ range` warning, `σ₀ > 0`, λ's finite, defaults from
      `BMM_DEFAULT_PARAMS`). Persist to localStorage like other settings.
- [ ] **P4-6** Trader management UI unchanged.

### Phase 5 — Trading tab + charts

- [ ] **P5-1** Trade input UI unchanged: `(μ, σ, amount)` + buy/sell.
- [ ] **P5-2** Trade routing in `trading.js`: same call,
      `dualMarket.distributionBuy(name, mu, sigma, amount)` — DualMarket
      dispatches to both engines.
- [ ] **P5-3** Smooth-kernel chart (left): unchanged.
- [ ] **P5-4** BMM chart (right): replace the line/bar with a **PDF curve**.
      X-axis: outcome value (range). Y-axis: density. Layers:
      - `belief.pdf(x)` baseline curve.
      - μ marker (vertical line), ±σ band shading.
      - Per-trader lot overlays: `Σ_lots q · payoff_GAUSSIAN(c, w, x)`
        as a tinted curve (scaled to fit alongside the density).
      - Preview overlay: prospective bump `q · payoff(c, w, x)`.
- [ ] **P5-5** Combined chart: both engines on a single density plot
      (bin density step function vs BMM PDF). Same x-axis. Position overlays
      stacked. Legend distinguishes the two engines.
- [ ] **P5-6** Live preview math: BMM side uses `previewDistributionBuy`
      (returns `q`, fair, spread breakdown, premium, peak payout).
- [ ] **P5-7** Discrete-trade UI: greyed-out / hidden when the BMM column is
      paired (since BMM has no discrete leg); or kept on smooth-kernel only
      with an explicit "smooth-kernel only" label.

### Phase 6 — Liquidity tab + Resolve tab

- [ ] **P6-1** Liquidity tab UI unchanged structurally.
- [ ] **P6-2** Resolve tab: resolve at value `θ*`.
- [ ] **P6-3** Smooth-kernel resolve viz: unchanged (kernel viz, winning bin).
- [ ] **P6-4** BMM resolve viz: belief PDF + payoff curves (one per
      contract present) + `θ*` marker. Annotate each trader's realised payout.
- [ ] **P6-5** Per-trader / per-LP payout tables: same structure both sides.
- [ ] **P6-6** Re-resolve: both engines re-run cleanly.

### Phase 7 — Stats panel + portfolios

- [ ] **P7-1** Trader portfolio cards: split into "Common" (peakPayout,
      expectedPayout, pnl) and "Engine-specific" sub-rows.
- [ ] **P7-2** LP portfolio cards: NAV per share + reserve coverage on BMM
      side; existing fields on smooth-kernel side.
- [ ] **P7-3** Combined-mode summary table: common rows with Δ; specific
      rows below.

### Phase 8 — Stories generator

- [ ] **P8-1** Extend `story.js` `_digestEngine`-equivalent logic so BMM
      digest renders meaningfully in the narrative (μ shift, σ change,
      reserve, expected liability).
- [ ] **P8-2** Per-action narration handles BMM lot impact (q, fair,
      spread breakdown, post-belief).
- [ ] **P8-3** Resolution profile: SMK section unchanged; BMM section shows
      PDF + payoff overlay (as ASCII bars).
- [ ] **P8-4** Per-user story: per-engine columns; BMM column lists lots
      and their post-resolve realisations.
- [ ] **P8-5** Verdict section: extend the three-lens verdict to compare a
      smooth-kernel AMM and a learning BMM (different categories — fairness,
      capital efficiency, learning).

### Phase 9 — Tests + polish + (stretch) gen-basis

- [ ] **P9-1** `test-engines.html` unit tests for BMM:
      - `priceGaussianPayoff` matches the closed form for several `(c, w,
        μ, σ)`.
      - `expectGaussianBump` matches `priceGaussianPayoff` when the belief
        is a Gen·exact Gaussian (`λ₂=1, λ₃=0, λ₄=0`).
      - `bayesUpdateGenExact` reduces to the Gaussian conjugate update at
        the Gaussian shape.
      - `requiredReserve` non-negative and monotone in α.
      - Round-trip `getState` / `loadState`.
      - Conservation at resolve: `mmCash_before == Σ payouts + LP residual +
        protocol fees`.
- [ ] **P9-2** Visual polish: dark/light theming for new BMM components,
      transitions, responsive widths, label clarity.
- [ ] **P9-3** README + `TASKS.md` update (the existing files describe the
      old comparison; refresh).
- [ ] **P9-4** (Stretch) Gen·basis: `engines/bmm/gen-basis.js` mixture +
      `bayesUpdateMixture` + mixture pricing; setup belief-kind toggle. Ship
      only if Phases 1–8 are stable.

---

## Math-correctness checklist

Before considering each phase complete, sanity-check:

1. **Conservation (BMM resolve)**: `mmCash_before + protocol_fees ==
   Σ trader gross payouts + LP residual`.
2. **Belief decay on no-info trade**: `bayesUpdateGenExact(belief, 0, 0,
   cfg).variance == max(belief.variance, σ_min²)`.
3. **GAUSSIAN price ≤ 1**: `price(GAUSSIAN(c, w), belief) ∈ [0, 1]` for all
   inputs.
4. **Gen·exact degeneracy**: `GenExactBelief(μ, σ, [1, 0, 0])` matches
   `N(μ, σ²)` to ≤ 1e-6 in mean, variance, pdf, cdf.
5. **Closed-form sanity**: `priceGaussianPayoff(c, w, μ, σ²)` symmetric in
   `|c − μ|`, monotone-decreasing in `|c − μ|`.
6. **Reserve safety**: after every successful trade, `mmCash ≥
   requiredReserve(book, belief)` (else the gate rejected it).
7. **No `Math.random`**: every BMM random draw flows through `Rng(seed)`.

---

## Out of scope

- CALL / PUT / SPREAD / BINARY / LINEAR contracts in BMM.
- Free-shape Gen·exact (adapting λ's from order flow). v1 keeps λ's frozen.
- Adaptive mixture component management (split / merge / spawn) — only
  fixed-mixture if Phase 9 is reached.
- BMM circuit breakers, alerts, breakers.ts.
- Backend / on-chain integration.

---

## Status

- **Phase 0–9: all complete.** The comparison playground now runs a user-chosen
  smooth-kernel AMM (L2-norm / LMSR / LS-LMSR) on the left against a Bayesian
  Market Maker (Gen·exact belief, GAUSSIAN-only contracts, MC-VaR reserve,
  NAV-based LP) on the right. All tabs (Setup → Trading → Liquidity → Resolve)
  + the deterministic Stories report work for the new pairing.
- Gen·basis (Phase 9 stretch) — deferred. Easy to add once tests demand it.

### What landed

- BMM math core ported faithfully from `continues-bmm/packages/core/src/` to
  vanilla ES5 under `engines/bmm/`. The λ₆ auto-stabiliser, bell-aware Simpson
  quadrature, and precision-weighted Bayesian update all match the TS reference.
- `BmmMarket` engine class exposing the same surface as the SMK engines
  (`getPool`, `distributionBuy/Sell`, `addLiquidity/removeLiquidity`, `resolve`,
  `getTraderPortfolio`, `getLpPortfolio`, etc.) so `DualMarket` dispatches
  uniformly.
- `DualMarket` refactored from `(this.lmsr, this.l2)` to `(this.smk, this.bmm)`
  with `smkVariant` selected at init. History capture and serialization extended
  with a `version: 2` schema; old saves are not auto-migrated (out of scope).
- Setup tab gains BMM-init inputs (`μ₀, σ₀, [λ₂, λ₃, λ₄]`, engine params) and a
  smooth-kernel variant picker.
- Stats cards show BMM-specific metrics (belief μ, σ, E[L(θ)], reserve, reserve
  coverage) alongside the common pool/wallet/P&L grid.
- Stories generator narrates the BMM-specific belief evolution + reserve
  state, replaces the SMK-specific "complete-set arbitrage" math with an
  architectural comparison (deterministic AMM vs. statistical MM with reserve
  gate).
- 6 new BMM unit-test suites in `test-engines.html` covering belief math,
  pricing, Bayes update, reserve monotonicity, BmmMarket conservation, and
  DualMarket save/load round-trip — all passing (24/24 green).
